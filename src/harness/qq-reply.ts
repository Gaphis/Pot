import { channelFor } from '../shared/channel.js';

// Reserve five seconds for the final upload and send. Other transports do
// not share QQ's passive reply window.
export function passiveUntil(groupId: string, timestamp: number) {
  const window=channelFor(groupId).passiveWindowMs;
  if (window) return Math.min(timestamp, Date.now()) + window - 5000;
}
