/**
 * Helpers for public display rules:
 *  - Products priced below Rs 10 are shown as "Price Not Disclosed".
 *  - Jobs with a zero/missing salary bound show "Not Disclosed" for that bound.
 */

export const PRICE_NOT_DISCLOSED = 'Price Not Disclosed';
export const SALARY_NOT_DISCLOSED = 'Not Disclosed';
export const PRICE_MIN_DISCLOSED = 10;

const toNumber = (value) => {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
};

export const isPriceDisclosed = (price) => toNumber(price) >= PRICE_MIN_DISCLOSED;

export const formatPriceValue = (price) => (isPriceDisclosed(price) ? price : PRICE_NOT_DISCLOSED);

export const formatProductForPublic = (product) => {
  if (!product || typeof product !== 'object') return product;
  const base = typeof product.toObject === 'function' ? product.toObject() : { ...product };
  const disclosed = isPriceDisclosed(base.price);

  const formatted = {
    ...base,
    price: disclosed ? base.price : PRICE_NOT_DISCLOSED,
    price_disclosed: disclosed,
  };

  if (base.originalPrice !== undefined) {
    formatted.originalPrice = isPriceDisclosed(base.originalPrice)
      ? base.originalPrice
      : PRICE_NOT_DISCLOSED;
  }

  return formatted;
};

const parseSalaryBound = (value) => {
  if (typeof value === 'string') {
    const match = value.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : 0;
  }
  return toNumber(value);
};

const parseSalaryRange = (salaryRange) => {
  if (salaryRange === null || salaryRange === undefined) {
    return { min: 0, max: 0 };
  }
  if (typeof salaryRange === 'number') {
    return { min: salaryRange, max: 0 };
  }
  if (typeof salaryRange === 'string') {
    const matches = salaryRange.match(/\d[\d,]*(?:\.\d+)?/g) || [];
    const numbers = matches
      .map((part) => Number(part.replace(/,/g, '')))
      .filter((num) => Number.isFinite(num));
    return { min: numbers[0] || 0, max: numbers[1] || 0 };
  }
  if (typeof salaryRange !== 'object') {
    return { min: 0, max: 0 };
  }
  return {
    min: parseSalaryBound(salaryRange.min),
    max: parseSalaryBound(salaryRange.max),
  };
};

export const isSalaryDisclosed = (salaryRange) => {
  const { min, max } = parseSalaryRange(salaryRange);
  return min > 0 || max > 0;
};

export const formatSalaryRange = (salaryRange) => {
  const { min, max } = parseSalaryRange(salaryRange);
  return {
    min: min > 0 ? min : SALARY_NOT_DISCLOSED,
    max: max > 0 ? max : SALARY_NOT_DISCLOSED,
  };
};

// Converts a salary range coming back from a client (which may contain display
// placeholders like "Not Disclosed") into the numeric shape stored in MongoDB.
export const normalizeSalaryRangeForWrite = (salaryRange) => parseSalaryRange(salaryRange);

export const applySalaryDisclosure = (job) => {
  if (!job || typeof job !== 'object') return job;
  const base = typeof job.toObject === 'function' ? job.toObject() : job;
  return {
    ...base,
    salary_range: formatSalaryRange(base.salary_range),
  };
};

export default {
  PRICE_NOT_DISCLOSED,
  SALARY_NOT_DISCLOSED,
  PRICE_MIN_DISCLOSED,
  isPriceDisclosed,
  formatPriceValue,
  formatProductForPublic,
  isSalaryDisclosed,
  formatSalaryRange,
  normalizeSalaryRangeForWrite,
  applySalaryDisclosure,
};
