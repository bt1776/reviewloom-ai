// Fixed sample reviews used by the guide pages' 'See a sample reply' button (public/mini-gen.js).
// Requests with sample:true and one of these exact texts don't use the visitor's free daily quota.
module.exports = new Set([
  "Friendly staff and quick service. They explained everything clearly and the price was fair. Will be back!",
  "Way overpriced. Paid almost double what I expected and nobody told me about the extra fees until the end.",
  "Terrible experience. Waited over an hour past my appointment and nobody even apologized. Never coming back.",
  "Service was okay but slow. The front desk seemed overwhelmed and it took three calls to get an update.",
  "Great work overall and fair price. Only reason it is not 5 stars is they showed up 30 minutes late.",
  "(5 stars, no written review)"
]);
