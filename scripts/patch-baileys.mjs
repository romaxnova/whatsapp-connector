// Patches Baileys so messages sent from this connector stop showing "Waiting for this message" on the
// owner's phone.
//
// Baileys 7.1.1 asks WhatsApp for the devices of the sender and the recipient on most sends (its device
// cache is short-lived), and then rebuilds the encryption session with every device that has a LID,
// even when the LID mapping was already known (force = true). The owner's own phone is among those
// devices: each send closes the session the phone holds with this connector and opens a new one, and
// the phone, after a few of those, can no longer decrypt its copy of what the connector sent, while
// the recipient's devices decrypt theirs. Upstream: WhiskeySockets/Baileys PR #2902 (not released).
//
// The patch keeps the forced rebuild only for LIDs this device had not mapped before (a real change
// of addressing), and only makes sure a session exists for the others.
//
// Runs in the image build after `npm ci`, and by hand after a local install: `node scripts/patch-baileys.mjs`.
// It fails the build when Baileys is not the version it was written for or the code it replaces is gone,
// so a Baileys upgrade cannot silently drop it.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const VERSION = '7.1.1';
const MARK = '/* patched: forced session rebuild only for newly mapped LIDs */';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('baileys/package.json'));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (pkg.version !== VERSION) {
  console.error(`patch-baileys: written for Baileys ${VERSION}, found ${pkg.version}. Check whether upstream fixed the forced session rebuild (PR #2902), then update or remove this patch.`);
  process.exit(1);
}

const file = join(root, 'lib/Socket/messages-send.js');
const src = readFileSync(file, 'utf8');
if (src.includes(MARK)) {
  console.log('patch-baileys: already applied');
  process.exit(0);
}

const before = `                await signalRepository.lidMapping.storeLIDPNMappings(lidResults.map(a => ({ lid: a.lid, pn: a.id })));
                // Force-refresh sessions for newly mapped LIDs to align identity addressing
                try {
                    const lids = lidResults.map(a => a.lid);
                    if (lids.length) {
                        await assertSessions(lids, true);
                    }
                }`;

const after = `                ${MARK}
                // What this device had already stored, read straight from its keys (no network lookup:
                // getLIDForPN would ask WhatsApp on a miss and store the answer, so nothing would look new).
                let storedMappings = {};
                try {
                    const pnUsers = lidResults.map(a => jidDecode(a.id)?.user).filter(Boolean);
                    storedMappings = (await signalRepository.lidMapping.keys.get('lid-mapping', pnUsers)) || {};
                }
                catch (e) {
                    logger.warn({ e }, 'could not read stored LID mappings; rebuilding sessions as before');
                }
                const newLids = [];
                const knownLids = [];
                for (const a of lidResults) {
                    const pnUser = jidDecode(a.id)?.user;
                    const lidUser = jidDecode(a.lid)?.user;
                    const known = !!pnUser && !!lidUser && storedMappings[pnUser] === lidUser;
                    (known ? knownLids : newLids).push(a.lid);
                }
                await signalRepository.lidMapping.storeLIDPNMappings(lidResults.map(a => ({ lid: a.lid, pn: a.id })));
                try {
                    if (newLids.length) {
                        logger.debug({ newLids }, 'rebuilding sessions for newly mapped LIDs');
                        await assertSessions(newLids, true);
                    }
                    if (knownLids.length) {
                        await assertSessions(knownLids);
                    }
                }`;

const count = src.split(before).length - 1;
if (count !== 1) {
  console.error(`patch-baileys: expected the forced session rebuild once in ${file}, found it ${count} times. Update this patch.`);
  process.exit(1);
}
writeFileSync(file, src.replace(before, after));
console.log(`patch-baileys: applied to Baileys ${VERSION}`);
