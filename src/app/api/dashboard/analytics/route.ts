import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth";

export async function GET(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session || !session.cafeId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const cafeId = session.cafeId;

    // Optional date range (ISO instants, computed by the client in its own timezone)
    const { searchParams } = new URL(req.url);
    const fromParam = searchParams.get("from");
    const toParam = searchParams.get("to");
    const rangeFrom = fromParam ? new Date(fromParam) : null;
    const rangeTo = toParam ? new Date(toParam) : null;
    const hasRange =
      !!rangeFrom && !!rangeTo && !isNaN(rangeFrom.getTime()) && !isNaN(rangeTo.getTime());

    if ((fromParam || toParam) && !hasRange) {
      return NextResponse.json({ error: "Invalid date range" }, { status: 400 });
    }
    if (hasRange && rangeFrom! > rangeTo!) {
      return NextResponse.json({ error: "Start date must be before end date" }, { status: 400 });
    }

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    // 1. Fetch all cafe orders
    const allOrders = await prisma.order.findMany({
      where: { cafeId },
      include: {
        table: true,
        items: true,
      },
      orderBy: { createdAt: "desc" },
    });

    const todayOrders = allOrders.filter(
      (o) => new Date(o.createdAt) >= startOfToday
    );

    const validTodayOrders = todayOrders.filter((o) => o.status !== "CANCELLED");
    const todaySales = validTodayOrders.reduce((sum, o) => sum + o.totalAmount, 0);

    const pendingOrdersCount = allOrders.filter((o) => o.status === "PENDING").length;
    const preparingOrdersCount = allOrders.filter((o) => o.status === "PREPARING").length;
    const readyOrdersCount = allOrders.filter((o) => o.status === "READY").length;

    // Orders in scope for the KPIs below: the selected range, or everything
    const scopedOrders = hasRange
      ? allOrders.filter((o) => {
          const t = new Date(o.createdAt);
          return t >= rangeFrom! && t <= rangeTo!;
        })
      : allOrders;

    const validAllOrders = scopedOrders.filter((o) => o.status !== "CANCELLED");
    const totalAllSales = validAllOrders.reduce((sum, o) => sum + o.totalAmount, 0);
    const avgOrderValue = validAllOrders.length > 0
      ? Math.round((totalAllSales / validAllOrders.length) * 100) / 100
      : 0;

    // 2. Best-selling items calculation
    const itemSalesMap = new Map<string, { name: string; quantity: number; revenue: number }>();
    for (const order of validAllOrders) {
      for (const item of order.items) {
        const existing = itemSalesMap.get(item.name) || {
          name: item.name,
          quantity: 0,
          revenue: 0,
        };
        existing.quantity += item.quantity;
        existing.revenue += item.totalPrice;
        itemSalesMap.set(item.name, existing);
      }
    }

    const topSellingItems = Array.from(itemSalesMap.values())
      .sort((a, b) => b.quantity - a.quantity)
      .slice(0, 5);

    // 3. Last 7 days trend
    const last7Days: Array<{ date: string; label: string; sales: number; count: number }> = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dayStart = new Date(d);
      dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(d);
      dayEnd.setHours(23, 59, 59, 999);

      const dayOrders = validAllOrders.filter((o) => {
        const orderDate = new Date(o.createdAt);
        return orderDate >= dayStart && orderDate <= dayEnd;
      });

      const daySales = dayOrders.reduce((sum, o) => sum + o.totalAmount, 0);

      last7Days.push({
        date: d.toISOString().split("T")[0],
        label: d.toLocaleDateString("en-US", { weekday: "short" }),
        sales: Math.round(daySales),
        count: dayOrders.length,
      });
    }

    // 3b. Day-by-day series for the selected range (capped at 366 days)
    const dailySeries: Array<{ date: string; label: string; sales: number; count: number }> = [];
    if (hasRange) {
      const dayKey = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const buckets = new Map<string, { sales: number; count: number }>();
      for (const o of validAllOrders) {
        const k = dayKey(new Date(o.createdAt));
        const b = buckets.get(k) || { sales: 0, count: 0 };
        b.sales += o.totalAmount;
        b.count += 1;
        buckets.set(k, b);
      }
      const cursor = new Date(rangeFrom!);
      cursor.setHours(0, 0, 0, 0);
      let guard = 0;
      while (cursor <= rangeTo! && guard < 366) {
        const k = dayKey(cursor);
        const b = buckets.get(k) || { sales: 0, count: 0 };
        dailySeries.push({
          date: k,
          label: cursor.toLocaleDateString("en-US", { day: "numeric", month: "short" }),
          sales: Math.round(b.sales),
          count: b.count,
        });
        cursor.setDate(cursor.getDate() + 1);
        guard++;
      }
    }

    // 4. Status distribution (scoped to the selected range when provided)
    const statusDistribution = {
      pending: scopedOrders.filter((o) => o.status === "PENDING").length,
      accepted: scopedOrders.filter((o) => o.status === "ACCEPTED").length,
      preparing: scopedOrders.filter((o) => o.status === "PREPARING").length,
      ready: scopedOrders.filter((o) => o.status === "READY").length,
      served: scopedOrders.filter((o) => o.status === "SERVED").length,
      cancelled: scopedOrders.filter((o) => o.status === "CANCELLED").length,
    };

    return NextResponse.json({
      todaySales,
      todayOrderCount: todayOrders.length,
      pendingCount: pendingOrdersCount,
      preparingCount: preparingOrdersCount,
      readyCount: readyOrdersCount,
      avgOrderValue,
      totalSales: totalAllSales,
      totalOrdersCount: scopedOrders.length,
      topSellingItems,
      last7Days,
      dailySeries,
      statusDistribution,
      // Full list for the range (used by CSV export); latest 6 for the overview
      recentOrders: hasRange ? scopedOrders : allOrders.slice(0, 6),
    });
  } catch (error) {
    console.error("Dashboard analytics error:", error);
    return NextResponse.json({ error: "Failed to calculate analytics" }, { status: 500 });
  }
}
