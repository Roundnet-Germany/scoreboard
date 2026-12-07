#!/usr/bin/env node
/**
 * Builds channel_registry (channel -> org) for every channel of every org in
 * an RTDB export, so self-service sign-ups can never claim a channel a console
 * org already uses - also one whose match-<n> was never written (the rules
 * only block channels with match data on their own). Run once before
 * deploying the sign-up rules, and again after assigning channels to a
 * console org by hand.
 *
 * Usage:
 *   node scripts/backfill-channel-registry.mjs <export.json> <out.json>
 *
 * Then import <out.json> in the Firebase Console at the node /channel_registry
 * (Realtime Database -> ⋮ -> Import JSON, with /channel_registry selected).
 * Entries already in the export's channel_registry are kept.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const [exportPath, outPath] = process.argv.slice(2);
if (!exportPath || !outPath) {
    console.error('Usage: node scripts/backfill-channel-registry.mjs <export.json> <out.json>');
    process.exit(1);
}

const data = JSON.parse(readFileSync(exportPath, 'utf8'));
const registry = { ...(data.channel_registry || {}) };
const conflicts = [];

for (const [orgId, org] of Object.entries(data.orgs || {})) {
    // Firebase exports objects with numeric keys as sparse arrays sometimes
    for (const [channel, court] of Object.entries(org?.channels || {})) {
        if (court == null) continue;
        if (registry[channel] && registry[channel] !== orgId) conflicts.push(`${channel}: ${registry[channel]} / ${orgId}`);
        else registry[channel] = orgId;
    }
}

if (conflicts.length) {
    console.error(`Channels assigned to two orgs - fix them in orgs first:\n  ${conflicts.join('\n  ')}`);
    process.exit(1);
}

writeFileSync(outPath, `${JSON.stringify(registry, null, 2)}\n`);
console.log(`${Object.keys(registry).length} channels written to ${outPath}`);
