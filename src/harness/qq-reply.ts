// Reserve five seconds for the final upload and send. Other transports do
// not share QQ's passive reply window.
export function passiveUntil(groupId: string, timestamp: number) {
  const match = /^qq:[^:]+:(group|friend):/.exec(groupId);
  if (!match) return;
  return Math.min(timestamp, Date.now()) + (match[1] === 'group' ? 300000 : 3600000) - 5000;
}
