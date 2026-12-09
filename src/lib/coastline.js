/**
 * How far a city is from the open Pacific, in miles. Used by City Match ("near the
 * beach" vs "day trips" vs inland).
 *
 * The coast is a hand-traced polyline of the California shoreline, Oregon to Mexico,
 * about 60 points (headlands, river mouths, beach towns). Bays aren't traced: Oakland
 * and San Jose measure to the ocean, not the bay shore, because "near the beach" means
 * the ocean. Accuracy is a few miles, which is plenty for the bands City Match uses.
 */

/** [lat, lng], north to south. */
const PACIFIC_COAST = [
  [42.0, -124.21], // Oregon border
  [41.75, -124.2], // Crescent City
  [41.3, -124.09], // Trinidad
  [40.8, -124.2], // Eureka (Samoa)
  [40.44, -124.41], // Cape Mendocino
  [40.03, -124.07], // Shelter Cove
  [39.45, -123.81], // Fort Bragg
  [38.95, -123.74], // Point Arena
  [38.33, -123.05], // Bodega Bay
  [38.0, -123.02], // Point Reyes
  [37.91, -122.69], // Bolinas
  [37.81, -122.53], // Golden Gate (Marin side)
  [37.76, -122.51], // Ocean Beach
  [37.62, -122.49], // Pacifica
  [37.46, -122.44], // Half Moon Bay
  [37.25, -122.41], // Pescadero
  [37.01, -122.2], // Davenport
  [36.96, -122.02], // Santa Cruz
  [36.8, -121.79], // Moss Landing
  [36.6, -121.89], // Monterey
  [36.31, -121.9], // Point Sur
  [35.97, -121.47], // Lucia
  [35.64, -121.19], // San Simeon
  [35.44, -120.89], // Cayucos
  [35.37, -120.86], // Morro Bay
  [35.18, -120.73], // Avila Beach
  [35.14, -120.64], // Pismo Beach
  [34.96, -120.65], // Guadalupe dunes
  [34.9, -120.67], // Point Sal
  [34.58, -120.65], // Point Arguello
  [34.45, -120.47], // Point Conception
  [34.47, -120.23], // Gaviota
  [34.41, -119.87], // Goleta
  [34.4, -119.69], // Santa Barbara
  [34.39, -119.52], // Carpinteria
  [34.27, -119.28], // Ventura
  [34.19, -119.24], // Oxnard (Silver Strand)
  [34.09, -119.06], // Point Mugu
  [34.0, -118.81], // Point Dume
  [34.03, -118.68], // Malibu
  [34.01, -118.5], // Santa Monica
  [33.98, -118.47], // Venice
  [33.92, -118.43], // El Segundo
  [33.84, -118.39], // Redondo Beach
  [33.74, -118.41], // Palos Verdes
  [33.71, -118.29], // San Pedro
  [33.76, -118.19], // Long Beach
  [33.74, -118.1], // Seal Beach
  [33.65, -118.0], // Huntington Beach
  [33.6, -117.88], // Newport Beach
  [33.54, -117.78], // Laguna Beach
  [33.46, -117.7], // Dana Point
  [33.42, -117.62], // San Clemente
  [33.19, -117.38], // Oceanside
  [33.15, -117.35], // Carlsbad
  [33.04, -117.29], // Encinitas
  [32.96, -117.27], // Del Mar
  [32.85, -117.27], // La Jolla
  [32.77, -117.25], // Mission Beach
  [32.67, -117.24], // Point Loma
  [32.58, -117.13], // Imperial Beach
  [32.53, -117.12], // Mexico border
];

const MILES_PER_DEG_LAT = 69.0;

/** Miles from a point to a segment, on a flat map scaled at the point's latitude (fine at these distances). */
function milesToSegment(lat, lng, [aLat, aLng], [bLat, bLng]) {
  const kx = MILES_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
  const ky = MILES_PER_DEG_LAT;
  const ax = (aLng - lng) * kx;
  const ay = (aLat - lat) * ky;
  const bx = (bLng - lng) * kx;
  const by = (bLat - lat) * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** Miles to the open Pacific (one decimal), or null without coordinates. */
function oceanMiles(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  let best = Infinity;
  for (let i = 1; i < PACIFIC_COAST.length; i++) {
    best = Math.min(best, milesToSegment(lat, lng, PACIFIC_COAST[i - 1], PACIFIC_COAST[i]));
  }
  return Math.round(best * 10) / 10;
}

module.exports = { oceanMiles, PACIFIC_COAST };
