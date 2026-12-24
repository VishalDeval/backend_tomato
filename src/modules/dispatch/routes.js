export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Rebuild the same plan from active assignments after restarts or cancellations.
// Each pair shares a pickup and has drops within 2 km. Either endpoint can be
// visited first, so the shorter route visits the closer one first.
export function planRoutes(orders) {
  const routes = new Map();
  const sorted = [...orders].sort((a, b) => a.id.localeCompare(b.id));
  const fromRestaurant = o => haversineKm(o.rest_lat, o.rest_lng, o.drop_lat, o.drop_lng);
  for (const order of sorted) {
    if (routes.has(order.id)) continue;
    let partner;
    let best = 2;
    for (const other of sorted) {
      if (other.id === order.id || routes.has(other.id) ||
          other.restaurant_id !== order.restaurant_id || other.rider_id !== order.rider_id) continue;
      const km = haversineKm(order.drop_lat, order.drop_lng, other.drop_lat, other.drop_lng);
      if (km <= best) {
        partner = other;
        best = km;
      }
    }
    if (!partner) continue;
    const [first, second] = [order, partner].sort((a, b) => fromRestaurant(a) - fromRestaurant(b));
    const stops = [first.id, second.id];
    routes.set(first.id, { stops, stop: 1 });
    routes.set(second.id, { stops, stop: 2, via: first });
  }
  return routes;
}
