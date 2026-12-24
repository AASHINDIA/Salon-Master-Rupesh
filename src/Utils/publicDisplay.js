/**
 * Helpers for public display rules:
 *  - Products priced below ₹1 are shown as "Price Not Disclosed".
 *  - Jobs with no salary (both min and max are 0) show "Not Disclosed".
 */

export const PRICE_NOT_DISCLOSED = 'Price Not Disclosed';
export const SALARY_NOT_DISCLOSED = 'Not Disclosed';

const toNumber = (value) => {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
};

export const isPriceDisclosed = (price) => toNumber(price) >= 1;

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

export const isSalaryDisclosed = (salaryRange) => {
  if (salaryRange === null || salaryRange === undefined) return false;
  if (typeof salaryRange === 'number') return Number.isFinite(salaryRange) && salaryRange > 0;
  if (typeof salaryRange === 'string') {
    const trimmed = salaryRange.trim();
    if (!trimmed || trimmed.toLowerCase() === SALARY_NOT_DISCLOSED.toLowerCase()) return false;
    const numbers = trimmed.match(/\d+(?:\.\d+)?/g);
    return numbers ? numbers.some((n) => Number(n) > 0) : true;
  }
  if (typeof salaryRange !== 'object') return false;
  const min = toNumber(salaryRange.min);
  const max = toNumber(salaryRange.max);
  return min > 0 || max > 0;
};

export const formatSalaryRange = (salaryRange) =>
  isSalaryDisclosed(salaryRange) ? salaryRange : SALARY_NOT_DISCLOSED;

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
  isPriceDisclosed,
  formatPriceValue,
  formatProductForPublic,
  isSalaryDisclosed,
  formatSalaryRange,
  applySalaryDisclosure,
};
