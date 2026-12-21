// Shared, dependency-free formatting and series assignment for the dashboard and its tests.
export const LIGHT_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600"];
export const DARK_COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05"];

export function entityColors(theme = "light") {
  return theme === "dark" ? DARK_COLORS : LIGHT_COLORS;
}

function volume(series) {
  const value = series.generated ?? series.totalGenerated ?? series.output ?? 0;
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

function byVolumeThenName(a, b) {
  return volume(b) - volume(a) || String(a.name).localeCompare(String(b.name));
}

function otherSeries(series) {
  const generated = series.reduce((sum, item) => sum + volume(item), 0);
  const values = series[0]?.values
    ? Array.from({ length: Math.max(...series.map((item) => item.values?.length ?? 0)) }, (_, index) => {
      const present = series.some((item) => Number.isFinite(Number(item.values?.[index])) && item.values?.[index] !== null);
      if (!present) return null;
      return series.reduce((sum, item) => {
        const value = item.values?.[index];
        return sum + (value === null || value === undefined || !Number.isFinite(Number(value)) ? 0 : Number(value));
      }, 0);
    })
    : undefined;
  const result = { name: "Other", generated };
  if (values) result.values = values;
  return result;
}

/**
 * Assign palette slots by generated volume, not by a hash. Backends retain pi=1 and claude=2.
 * More than four ordinary series are folded into one neutral Other series after the four largest.
 */
export function assignSeriesSlots(series, { backends = false } = {}) {
  if (backends) {
    const result = series.map((item) => ({ ...item }));
    const used = new Set();
    for (const item of result) {
      if (item.name === "pi") {
        item.slot = 1;
        used.add(1);
      } else if (item.name === "claude") {
        item.slot = 2;
        used.add(2);
      }
    }
    const unknown = result.filter((item) => item.name !== "pi" && item.name !== "claude").sort(byVolumeThenName);
    for (const item of unknown) {
      let slot = 1;
      while (used.has(slot)) slot++;
      item.slot = slot;
      used.add(slot);
    }
    return result;
  }
  const ordered = [...series].sort(byVolumeThenName);
  const selected = ordered.slice(0, 4).map((item, index) => ({ ...item, slot: index + 1 }));
  if (ordered.length <= 4) return selected;
  const rest = ordered.slice(4);
  selected.push({ ...otherSeries(rest), slot: 5 });
  return selected;
}

export function seriesColor(series, theme = "light") {
  if (series.name === "Other" || series.slot > 4 || series.slot === undefined) return "var(--other-series)";
  return entityColors(theme)[series.slot - 1] ?? "var(--other-series)";
}

export function assignSeriesColors(series, theme = "light", options = {}) {
  return assignSeriesSlots(series, options).map((item) => ({ ...item, color: seriesColor(item, theme) }));
}

/** Return 4–6 nice ticks, including zero, with integer token steps or speed steps no finer than 0.1. */
export function niceTicks(maximum, options = {}) {
  const integer = options.integer ?? !options.speed;
  const minimumStep = options.minStep ?? (integer ? 1 : 0.1);
  const numericMaximum = Number(maximum);
  const value = Number.isFinite(numericMaximum) && numericMaximum > 0 ? numericMaximum : 1;
  const exponents = new Set();
  for (let exponent = -12; exponent <= 0; exponent++) exponents.add(exponent);
  const center = Math.floor(Math.log10(value));
  for (let exponent = center - 3; exponent <= center + 3; exponent++) exponents.add(exponent);
  const candidates = new Set();
  for (const exponent of exponents) {
    for (const mantissa of [1, 2, 5, 10]) {
      const step = mantissa * 10 ** exponent;
      if (Number.isFinite(step) && step >= minimumStep) candidates.add(step);
    }
  }
  const intervals = (step) => Math.max(1, Math.ceil(value / step - 1e-12));
  const valid = [...candidates].filter((step) => intervals(step) >= 3 && intervals(step) <= 5);
  const pool = valid.length ? valid : [...candidates].filter((step) => intervals(step) < 3);
  const choices = pool.length ? pool : [...candidates];
  choices.sort((a, b) => Math.abs(intervals(a) - 4) - Math.abs(intervals(b) - 4) || a - b);
  const step = choices[0] ?? minimumStep;
  const count = Math.max(3, intervals(step));
  const ticks = Array.from({ length: count + 1 }, (_, index) => Number((index * step).toPrecision(12)));
  // Multiplication can round the last tick just below the input at extreme magnitudes.
  if (ticks[ticks.length - 1] < value) ticks[ticks.length - 1] = value;
  return ticks;
}

export function formatNumber(value, digits = 0) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const places = Math.max(0, Math.min(20, Math.trunc(digits)));
  return new Intl.NumberFormat("en-US", {
    useGrouping: true,
    minimumFractionDigits: places,
    maximumFractionDigits: places,
  }).format(Number(value)).replace(/,/g, "\u2009");
}

export function formatSpeed(value) {
  return formatNumber(value, 1);
}

export function formatCost(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  return `$${formatNumber(value, 2)}`;
}

export function formatTimestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const pad = (part) => String(part).padStart(2, "0");
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function barWidth(band) {
  const slot = Number.isFinite(Number(band)) && Number(band) > 0 ? Number(band) : 1;
  return Math.max(4, Math.min(24, slot * 0.6));
}
