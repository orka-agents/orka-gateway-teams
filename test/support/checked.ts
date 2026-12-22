import { createCheckedRoom, type RoomDecision } from '../../src/checked-room.js';

export function testRoom(tenantId: string, conversationId: string, senderId: string, decision: () => RoomDecision) {
  const appId = '00000000-0000-4000-8000-000000001234';
  return createCheckedRoom({
    tenantId, conversationId, userIds: [senderId], appIds: [appId],
    async readAudience() {
      const verdict = decision();
      if (verdict === 'retry') throw new Error('unavailable');
      return { complete: true, tenantId, conversationId, conversationType: 'groupChat',
        userIds: [senderId], appIds: verdict === 'allow' ? [appId] : [appId, 'other'] };
    },
  });
}
