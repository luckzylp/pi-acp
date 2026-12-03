import { readFileSync } from 'node:fs'

const path = process.argv[2]
const gatedTiers = (process.argv[3] ?? 'MANDATORY,CAPABILITY').split(',')
if (!path) {
  console.error('usage: node scripts/check-tck-report.mjs <report.json>')
  process.exit(2)
}

const report = JSON.parse(readFileSync(path, 'utf-8'))
const counts = report?.verdict?.tier_counts ?? {}

for (const tier of ['MANDATORY', 'CAPABILITY', 'ADVISORY', 'INFORMATIONAL']) {
  const c = counts[tier]
  if (!c) continue
  console.log(`${tier.padEnd(13)} pass=${c.PASS} fail=${c.FAIL} skipped=${c.SKIPPED} not_tested=${c.NOT_TESTED}`)
}

console.log(`verdict.conformant = ${report?.verdict?.conformant}`)

// Advisory/informational rows are reported but do not gate: they cover
// unstable or draft requirements the adapter may legitimately skip.
const blocking = gatedTiers.reduce((sum, tier) => sum + (counts[tier]?.FAIL ?? 0), 0)
if (blocking > 0) {
  console.error(`\n${blocking} blocking ACP conformance failure(s) in ${gatedTiers.join(', ')}`)
  process.exit(1)
}
