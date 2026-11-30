// 16-byte aligned Arena στη γραμμική μνήμη του Wasm (GC root)
let geoArena: ArrayBuffer = new ArrayBuffer(0);
let geoArenaPtr: usize = 0;
let geoArenaCap: i32 = 0;
let geoArenaOffset: i32 = 0;

const EARTH_RADIUS_M: f64 = 6371008.8;
const DEG_TO_RAD: f64 = Math.PI / 180.0;
const SCALE_30: f64 = 1073741824.0; // 2^30

export function geoInitArena(totalBytes: i32): u32 {
  const cap = (totalBytes + 15) & ~15;
  geoArena = new ArrayBuffer(cap);
  geoArenaPtr = changetype<usize>(geoArena);
  geoArenaCap = cap;
  geoArenaOffset = 0;
  return geoArenaPtr as u32;
}

export function geoResetArena(): void {
  geoArenaOffset = 0;
}

export function geoAllocAligned(byteLength: i32): u32 {
  const aligned = (byteLength + 15) & ~15;
  if (geoArenaOffset + aligned > geoArenaCap) {
    unreachable();
  }
  const ptr = geoArenaPtr + <usize>geoArenaOffset;
  memory.fill(ptr, 0, <usize>aligned);
  geoArenaOffset += aligned;
  return ptr as u32;
}

// =====================================================================
// 1. MORTON / Z-ORDER BIT INTERLEAVING (O(1) Magic Masks) & BASE32
// =====================================================================

/** Απλώνει 30 bits ενός u32 στις άρτιες θέσεις (0, 2, 4, ..., 58) ενός u64 */
@inline
function spreadBits30(v: u32): u64 {
  let x: u64 = <u64>(v & 0x3fffffff);
  x = (x | (x << 16)) & 0x0000ffff0000ffff;
  x = (x | (x << 8)) & 0x00ff00ff00ff00ff;
  x = (x | (x << 4)) & 0x0f0f0f0f0f0f0f0f;
  x = (x | (x << 2)) & 0x3333333333333333;
  x = (x | (x << 1)) & 0x5555555555555555;
  return x;
}

/** Συμπτύσσει τις άρτιες θέσεις ενός u64 πίσω σε 30-bit u32 σε O(1) */
@inline
function compactBits30(x: u64): u32 {
  x &= 0x5555555555555555;
  x = (x | (x >>> 1)) & 0x3333333333333333;
  x = (x | (x >>> 2)) & 0x0f0f0f0f0f0f0f0f;
  x = (x | (x >>> 4)) & 0x00ff00ff00ff00ff;
  x = (x | (x >>> 8)) & 0x0000ffff0000ffff;
  x = (x | (x >>> 16)) & 0x000000003fffffff;
  return <u32>x;
}

/** Επίσημο αλφάβητο Geohash Base32: 0123456789bcdefghjkmnpqrstuvwxyz */
@inline
function base32EncodeVal(idx: i32): u8 {
  if (idx < 10) return <u8>(48 + idx);         // '0'..'9'
  if (idx < 17) return <u8>(88 + idx);         // 'b'..'h' (98..104)
  if (idx < 19) return <u8>(89 + idx);         // 'j'..'k' (106..107)
  if (idx < 21) return <u8>(90 + idx);         // 'm'..'n' (109..110)
  return <u8>(91 + idx);                       // 'p'..'z' (112..122)
}

@inline
function base32DecodeByte(ch: u8): i32 {
  if (ch >= 48 && ch <= 57) return <i32>(ch - 48);
  if (ch >= 65 && ch <= 90) ch = ch + 32; // Case-insensitive
  if (ch >= 98 && ch <= 104) return <i32>(ch - 98) + 10;
  if (ch >= 106 && ch <= 107) return <i32>(ch - 106) + 17;
  if (ch >= 109 && ch <= 110) return <i32>(ch - 109) + 19;
  if (ch >= 112 && ch <= 122) return <i32>(ch - 112) + 21;
  return -1;
}

@inline
function quantizeLat30(lat: f64): u32 {
  if (lat <= -90.0) return 0;
  if (lat >= 90.0) return 0x3fffffff;
  const norm: f64 = ((lat + 90.0) / 180.0) * SCALE_30;
  const q: u32 = <u32>Math.floor(norm);
  return q > 0x3fffffff ? 0x3fffffff : q;
}

@inline
function quantizeLon30(lon: f64): u32 {
  if (lon <= -180.0) return 0;
  if (lon >= 180.0) return 0x3fffffff;
  const norm: f64 = ((lon + 180.0) / 360.0) * SCALE_30;
  const q: u32 = <u32>Math.floor(norm);
  return q > 0x3fffffff ? 0x3fffffff : q;
}

@inline
function writeHash60AsBase32(hash60: u64, precision: i32, outPtr: usize): void {
  for (let c: i32 = 0; c < precision; c++) {
    const shift: u64 = <u64>(60 - (c + 1) * 5);
    const val5: i32 = <i32>((hash60 >>> shift) & 31);
    store<u8>(outPtr + <usize>c, base32EncodeVal(val5));
  }
}

/**
 * Κωδικοποιεί (lat, lon) σε Base32 Geohash μήκους `precision` (1..12 χαρακτήρες).
 */
export function geohashEncode(
  lat: f64,
  lon: f64,
  precision: i32,
  outPtr: usize
): i32 {
  const p: i32 = precision < 1 ? 1 : precision > 12 ? 12 : precision;
  const latBits: u32 = quantizeLat30(lat);
  const lonBits: u32 = quantizeLon30(lon);

  const hash60: u64 = (spreadBits30(lonBits) << 1) | spreadBits30(latBits);
  writeHash60AsBase32(hash60, p, outPtr);
  return p;
}

/**
 * Αποκωδικοποιεί ένα Base32 Geohash και γράφει στο `outBoundsPtr` 6 τιμές f64:
 * [centerLat, centerLon, minLat, maxLat, minLon, maxLon].
 */
export function geohashDecode(
  inPtr: usize,
  len: i32,
  outBoundsPtr: usize
): i32 {
  if (len < 1 || len > 12) return 0;

  let prefixBits: u64 = 0;
  for (let i: i32 = 0; i < len; i++) {
    const d: i32 = base32DecodeByte(load<u8>(inPtr + <usize>i));
    if (d < 0) return 0;
    prefixBits = (prefixBits << 5) | (<u64>d);
  }

  const totalBits: i32 = len * 5;
  const remBits: i32 = 60 - totalBits;
  const alignedMin60: u64 = prefixBits << (<u64>remBits);
  const lowMask: u64 = remBits == 0 ? 0 : ((<u64>1) << (<u64>remBits)) - 1;
  const alignedMax60: u64 = alignedMin60 | lowMask;

  const minLonQ: u32 = compactBits30(alignedMin60 >>> 1);
  const minLatQ: u32 = compactBits30(alignedMin60);
  const maxLonQ: u32 = compactBits30(alignedMax60 >>> 1);
  const maxLatQ: u32 = compactBits30(alignedMax60);

  const minLat: f64 = (<f64>minLatQ / SCALE_30) * 180.0 - 90.0;
  const maxLat: f64 = ((<f64>maxLatQ + 1.0) / SCALE_30) * 180.0 - 90.0;
  const minLon: f64 = (<f64>minLonQ / SCALE_30) * 360.0 - 180.0;
  const maxLon: f64 = ((<f64>maxLonQ + 1.0) / SCALE_30) * 360.0 - 180.0;

  store<f64>(outBoundsPtr, (minLat + maxLat) * 0.5);      // centerLat
  store<f64>(outBoundsPtr + 8, (minLon + maxLon) * 0.5);  // centerLon
  store<f64>(outBoundsPtr + 16, minLat);
  store<f64>(outBoundsPtr + 24, maxLat);
  store<f64>(outBoundsPtr + 32, minLon);
  store<f64>(outBoundsPtr + 40, maxLon);
  return 1;
}

/**
 * Υπολογίζει το κεντρικό κελί + τους 8 γείτονές του (έως 9 Geohashes μήκους `precision`)
 * απευθείας μέσω αποπλοκής των Morton συντεταγμένων (υποστηρίζει και wrap στον 180ο μεσημβρινό).
 */
export function geohashNeighbors(
  lat: f64,
  lon: f64,
  precision: i32,
  outPtr: usize
): i32 {
  const p: i32 = precision < 1 ? 1 : precision > 12 ? 12 : precision;
  const totalBits: i32 = p * 5;
  const lonBitsCount: i32 = (totalBits + 1) >> 1;
  const latBitsCount: i32 = totalBits >> 1;

  const lonShift: i32 = 30 - lonBitsCount;
  const latShift: i32 = 30 - latBitsCount;

  const lonCell: i32 = <i32>(quantizeLon30(lon) >>> lonShift);
  const latCell: i32 = <i32>(quantizeLat30(lat) >>> latShift);

  const maxLatCells: i32 = 1 << latBitsCount;
  const lonMask: i32 = (1 << lonBitsCount) - 1;

  let written: i32 = 0;

  for (let dLat: i32 = -1; dLat <= 1; dLat++) {
    const nLat: i32 = latCell + dLat;
    if (nLat < 0 || nLat >= maxLatCells) continue;

    for (let dLon: i32 = -1; dLon <= 1; dLon++) {
      const nLon: i32 = (lonCell + dLon) & lonMask;
      const nLon30: u32 = (<u32>nLon) << lonShift;
      const nLat30: u32 = (<u32>nLat) << latShift;

      const nHash60: u64 = (spreadBits30(nLon30) << 1) | spreadBits30(nLat30);
      writeHash60AsBase32(nHash60, p, outPtr + <usize>(written * p));
      written++;
    }
  }

  return written;
}

// =====================================================================
// 2. HAVERSINE GREAT-CIRCLE DISTANCE & BATCH RADIUS FILTER
// =====================================================================

/** Ακριβής απόσταση Haversine σε μέτρα πάνω στη σφαίρα της Γης */
export function geoHaversineMeters(
  lat1: f64,
  lon1: f64,
  lat2: f64,
  lon2: f64
): f64 {
  const dLat: f64 = (lat2 - lat1) * DEG_TO_RAD;
  const dLon: f64 = (lon2 - lon1) * DEG_TO_RAD;
  const rLat1: f64 = lat1 * DEG_TO_RAD;
  const rLat2: f64 = lat2 * DEG_TO_RAD;

  const sinHalfLat: f64 = Math.sin(dLat * 0.5);
  const sinHalfLon: f64 = Math.sin(dLon * 0.5);

  const a: f64 =
    sinHalfLat * sinHalfLat +
    Math.cos(rLat1) * Math.cos(rLat2) * sinHalfLon * sinHalfLon;
  const c: f64 = 2.0 * Math.atan2(Math.sqrt(a), Math.sqrt(1.0 - a));
  return EARTH_RADIUS_M * c;
}

/**
 * Φιλτράρει μαζικά `count` υποψήφια σημεία στη γραμμική μνήμη του Wasm.
 * Γράφει τα indices (i32) στο `outIdxPtr` και τις αποστάσεις (f64) στο `outDistPtr`.
 */
export function geoFilterRadiusBatch(
  qLat: f64,
  qLon: f64,
  radiusMeters: f64,
  latsPtr: usize,
  lonsPtr: usize,
  count: i32,
  outIdxPtr: usize,
  outDistPtr: usize
): i32 {
  // Γρήγορο bounding-box pre-filter σε μοίρες (με 2% περιθώριο ασφαλείας)
  const maxDeltaLat: f64 = (radiusMeters / 111000.0) * 1.02;
  let matches: i32 = 0;

  for (let i: i32 = 0; i < count; i++) {
    const off8: usize = <usize>i << 3;
    const pLat: f64 = load<f64>(latsPtr + off8);
    if (Math.abs(pLat - qLat) > maxDeltaLat) continue;

    const pLon: f64 = load<f64>(lonsPtr + off8);
    const dist: f64 = geoHaversineMeters(qLat, qLon, pLat, pLon);

    if (dist <= radiusMeters) {
      store<i32>(outIdxPtr + (<usize>matches << 2), i);
      store<f64>(outDistPtr + (<usize>matches << 3), dist);
      matches++;
    }
  }

  return matches;
}
