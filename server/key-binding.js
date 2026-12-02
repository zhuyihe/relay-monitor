import { identifyChannelsCached } from "./key-agent-identify.js";
import { assertChannelKeyScope } from "../lib/channel-key-binding.js";

export async function verifyChannelKeyScope(rt, own, ref, channelIds, { identified = null } = {}) {
  identified ||= await identifyChannelsCached(rt, own, { fresh: true, requiredChannelIds: channelIds });
  assertChannelKeyScope(identified, ref, channelIds);
  return { version: 1, source: "own_channel_keys", etag: identified.etag ?? null,
    verifiedAtMs: identified.confirmedAtMs ?? identified.fetchedAtMs ?? Date.now(),
    stationId: own.id, upstreamStationId: ref.stationId, tokenId: Number(ref.tokenId),
    channelIds: [...channelIds].sort((a, b) => a - b),
    keys: channelIds.map((id) => {
      const slot = identified.channels.find((channel) => Number(channel.channelId) === Number(id)).slots[0];
      return { channelId: id, fingerprint: slot.fingerprint ?? null, matchedBy: slot.matches[0].via ?? null };
    }) };
}
