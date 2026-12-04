// Seeded mock data — copied from the Tier 1/Tier 2 rehearsal app
// (~/workspace/ajaia-rehearsal/tier-app/lib/seed.js) so this standalone
// backend works on exactly the same SidelineReel domain data.
export const SEED = {
  team: "Westside U12 Hawks",
  games: [
    { id: "g1", label: "Sat vs. Riverton", score: "3–1 W" },
    { id: "g2", label: "Sun vs. Northgate", score: "2–2 D" },
  ],
  kids: [
    { id: "k1", name: "Maya R.", number: 7 },
    { id: "k2", name: "Leo T.", number: 10 },
    { id: "k3", name: "Sofia K.", number: 4 },
  ],
  clips: [
    { id: "c1", kidId: "k1", gameId: "g1", title: "Breakaway goal", time: "12:40", status: "approved" },
    { id: "c2", kidId: "k1", gameId: "g1", title: "Assist — cross from left", time: "28:05", status: "pending" },
    { id: "c3", kidId: "k2", gameId: "g1", title: "Free-kick off the bar", time: "33:20", status: "approved" },
    { id: "c4", kidId: "k2", gameId: "g2", title: "Header goal", time: "09:15", status: "pending" },
    { id: "c5", kidId: "k3", gameId: "g2", title: "Last-man tackle", time: "41:50", status: "approved" },
    { id: "c6", kidId: "k3", gameId: "g2", title: "Through-ball assist", time: "52:30", status: "pending" },
  ],
};
