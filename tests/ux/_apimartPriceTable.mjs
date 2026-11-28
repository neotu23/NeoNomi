/** Public APIMart table shape for the video estimate walkthroughs. Rates are USD/second. */
export function apimartVideoPriceTable(ratesByModel) {
  const video = Object.entries(ratesByModel).map(([id, rates]) => ({
    id,
    specification: 'second',
    billing_type: 'per_second',
    fixed_prices: {
      unit: 'usd_per_second',
      dimension: 'resolution',
      items: Object.entries(rates).map(([key, after_discount]) => ({ key, after_discount })),
    },
  }))
  return { success: true, data: { models: { image: [], video } } }
}
