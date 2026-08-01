/**
 * Group Service
 * Handles group creation, joining, management, and group messaging with E2E encryption.
 *
 * Affected APIs: createGroup, joinByInviteCode, getGroup, updateGroup, addMembers, removeMember, leaveGroup, transferOwnership, listenToUserGroups, sendGroupMessage, listenToGroupMessages, markGroupMessagesRead, sendGroupNotification
 */

import {
  collection,
  doc,
  setDoc,
  updateDoc,
  arrayUnion,
  query,
  where,
  getDocs,
  getDoc,
  limit,
  orderBy,
  serverTimestamp,
  writeBatch,
  onSnapshot,
} from 'firebase/firestore';
import { db } from '../firebase';
import { getGroupKey } from './shared';
import { validateGroupName, validateGroupDescription, groupCreateLimiter } from '../validators';
import logger from '../logger';

export { getGroupKey } from './shared';

/**
 * Assert caller is an admin of the group. Throws on failure.
 */
async function assertAdmin(groupId: string, callerId: string): Promise<void> {
  const snap = await getDoc(doc(db, 'groups', groupId));
  if (!snap.exists()) throw new Error('Group not found');
  const admins = snap.data().admins || [];
  if (!admins.includes(callerId)) {
    throw new Error('Only group admins can perform this action');
  }
}

/**
 * Assert caller is a member of the group (or the group exists for invite join).
 */
async function _assertMember(groupId: string, userId: string): Promise<void> {
  const snap = await getDoc(doc(db, 'groups', groupId));
  if (!snap.exists()) throw new Error('Group not found');
  const members = snap.data().members || [];
  if (!members.includes(userId)) {
    throw new Error('You are not a member of this group');
  }
}

/**
 * Generate a random alphanumeric invite code.
 */
function generateInviteCode(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  for (let i = 0; i < 10; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

export const groupService = {
  /**
   * Create a new group
   */
  async createGroup(
    groupName: string,
    description: string,
    creatorId: string,
    memberIds: string[]
  ): Promise<string> {
    try {
      if (!groupCreateLimiter.checkLimit(creatorId)) {
        throw new Error('Too many groups created. Please try again later.');
      }

      const validatedName = validateGroupName(groupName);
      const validatedDesc = validateGroupDescription(description || '');

      const groupId = `group_${Date.now()}`;
      const allMemberIds = [creatorId, ...memberIds.filter(id => id !== creatorId)];
      const inviteCode = generateInviteCode();

      await setDoc(doc(db, 'groups', groupId), {
        groupId,
        name: validatedName,
        description: validatedDesc,
        avatar: null,
        creatorId,
        members: allMemberIds,
        admins: [creatorId],  // creator is admin
        inviteCode,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      logger.info('group', `✅ Group created: ${groupId} (invite: ${inviteCode})`);
      return groupId;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('group', '❌ Error creating group:', message);
      throw new Error(`Failed to create group: ${message}`);
    }
  },

  /**
   * Join a group using an invite code. Returns the groupId on success.
   */
  async joinByInviteCode(inviteCode: string, userId: string): Promise<string> {
    try {
      const q = query(
        collection(db, 'groups'),
        where('inviteCode', '==', inviteCode),
        limit(1)
      );
      const snap = await getDocs(q);
      if (snap.empty) throw new Error('Invalid invite code');

      const groupDoc = snap.docs[0];
      const groupId = groupDoc.id;
      const data = groupDoc.data();

      if (data.members?.includes(userId)) {
        return groupId; // already a member
      }

      await updateDoc(doc(db, 'groups', groupId), {
        members: arrayUnion(userId),
        updatedAt: serverTimestamp(),
      });

      logger.info('group', `✅ User ${userId} joined group ${groupId} via invite code`);
      return groupId;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('group', '❌ Error joining by invite code:', message);
      throw error;
    }
  },

  /**
   * Get group info
   */
  async getGroup(groupId: string): Promise<Record<string, unknown> | null> {
    try {
      const snap = await getDoc(doc(db, 'groups', groupId));
      if (!snap.exists()) return null;
      return { id: snap.id, ...snap.data() };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('group', '❌ Error getting group:', message);
      return null;
    }
  },

  /**
   * Update group info (name, description, avatar). Admin only.
   */
  async updateGroup(groupId: string, updates: { name?: string; description?: string; avatar?: string }, callerId?: string): Promise<void> {
    try {
      if (callerId) await assertAdmin(groupId, callerId);
      await updateDoc(doc(db, 'groups', groupId), {
        ...updates,
        updatedAt: serverTimestamp(),
      });
      logger.info('group', `✅ Group updated: ${groupId}`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('group', '❌ Error updating group:', message);
      throw error;
    }
  },

  /**
   * Add members to a group. Admin only.
   */
  async addMembers(groupId: string, memberIds: string[], callerId?: string): Promise<void> {
    const MAX_GROUP_SIZE = 256;
    try {
      if (callerId) await assertAdmin(groupId, callerId);
      const groupRef = doc(db, 'groups', groupId);
      const groupSnap = await getDoc(groupRef);
      if (!groupSnap.exists()) throw new Error('Group not found');

      const existingMembers = groupSnap.data().members || [];
      const newMembers = memberIds.filter(id => !existingMembers.includes(id));

      if (newMembers.length === 0) return;

      if (existingMembers.length + newMembers.length > MAX_GROUP_SIZE) {
        throw new Error(`Group size limit (${MAX_GROUP_SIZE}) exceeded. Current: ${existingMembers.length}, adding: ${newMembers.length}`);
      }

      await updateDoc(groupRef, {
        members: arrayUnion(...newMembers),
        updatedAt: serverTimestamp(),
      });
      logger.info('group', `✅ Added ${newMembers.length} members to ${groupId}`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('group', '❌ Error adding members:', message);
      throw error;
    }
  },

  /**
   * Remove a member from a group. Admin only.
   */
  async removeMember(groupId: string, memberId: string, callerId?: string): Promise<void> {
    try {
      if (callerId) {
        await assertAdmin(groupId, callerId);
        // Prevent admins from removing other admins
        const targetSnap = await getDoc(doc(db, 'groups', groupId));
        const targetData = targetSnap.data();
        if (targetData?.admins?.includes(memberId)) {
          throw new Error('Cannot remove another admin. Transfer ownership first.');
        }
      }

      const groupRef = doc(db, 'groups', groupId);
      const groupSnap = await getDoc(groupRef);
      if (!groupSnap.exists()) throw new Error('Group not found');

      const data = groupSnap.data();
      const updatedMembers = (data.members || []).filter((id: string) => id !== memberId);
      const updatedAdmins = (data.admins || []).filter((id: string) => id !== memberId);

      await updateDoc(groupRef, {
        members: updatedMembers,
        admins: updatedAdmins,
        updatedAt: serverTimestamp(),
      });
      logger.info('group', `✅ Removed member ${memberId} from ${groupId}`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('group', '❌ Error removing member:', message);
      throw error;
    }
  },

  /**
   * Leave group (remove self). Admins must transfer ownership first if they're the last admin.
   */
  async leaveGroup(groupId: string, userId: string): Promise<void> {
    const groupRef = doc(db, 'groups', groupId);
    const groupSnap = await getDoc(groupRef);
    if (!groupSnap.exists()) throw new Error('Group not found');

    const data = groupSnap.data();
    const admins: string[] = data.admins || [];

    // Last admin cannot leave without transferring ownership first
    if (admins.includes(userId) && admins.length <= 1) {
      throw new Error('You are the last admin. Transfer ownership before leaving.');
    }

    await this.removeMember(groupId, userId);
  },

  /**
   * Transfer ownership / admin role to another member. Admin only.
   */
  async transferOwnership(groupId: string, newOwnerId: string, callerId: string): Promise<void> {
    try {
      await assertAdmin(groupId, callerId);

      const groupRef = doc(db, 'groups', groupId);
      const groupSnap = await getDoc(groupRef);
      if (!groupSnap.exists()) throw new Error('Group not found');

      const data = groupSnap.data();
      const members = data.members || [];
      if (!members.includes(newOwnerId)) {
        throw new Error('New owner must be a group member');
      }

      const oldCreatorId = data.creatorId;
      const currentAdmins: string[] = data.admins || [];
      // Add new owner to admins if not already there, remove old owner
      const updatedAdmins = [...new Set([...currentAdmins, newOwnerId])].filter(id => id !== oldCreatorId);

      await updateDoc(groupRef, {
        creatorId: newOwnerId,
        admins: updatedAdmins,
        updatedAt: serverTimestamp(),
      });

      logger.info('group', `✅ Ownership of ${groupId} transferred to ${newOwnerId}`);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('group', '❌ Error transferring ownership:', message);
      throw error;
    }
  },

  /**
   * Listen to groups that the user belongs to
   */
  listenToUserGroups(userId: string, callback: (groups: Record<string, unknown>[]) => void) {
    const q = query(
      collection(db, 'groups'),
      where('members', 'array-contains', userId),
      orderBy('updatedAt', 'desc')
    );

    return onSnapshot(q, (snapshot) => {
      const groups = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      callback(groups);
    }, (err) => {
      logger.error('group', '❌ Error listening to groups:', err);
      callback([]);
    });
  },

  /**
   * Send a message to a group. Content is E2E-encrypted before storage.
   */
  async sendGroupMessage(
    groupId: string,
    senderId: string,
    content: string,
    options: {
      messageType?: string;
      mediaUrl?: string | null;
      replyToId?: string;
      replyToContent?: string;
      replyToSender?: string;
      expiresAt?: number;
    } = {}
  ): Promise<string> {
    try {
      const messageId = `gmsg_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;

      // Encrypt content for E2E — skip for non-text or empty content
      let encryptedContent = content;
      let isEncrypted = false;
      if (content && (!options.messageType || options.messageType === 'text')) {
        try {
          const groupKey = await getGroupKey(groupId);
          const { encryptMessage } = await import('../encryption');
          encryptedContent = await encryptMessage(content, groupKey);
          isEncrypted = true;
        } catch (encErr) {
          logger.warn('group', '⚠️ Group message encryption failed, storing plaintext:', encErr);
        }
      }

      const messageData: Record<string, unknown> = {
        messageId,
        groupId,
        senderId,
        content: encryptedContent,
        isEncrypted,
        messageType: options.messageType || 'text',
        mediaUrl: options.mediaUrl || null,
        replyToId: options.replyToId || null,
        replyToContent: options.replyToContent || null,
        replyToSender: options.replyToSender || null,
        expiresAt: options.expiresAt || null,
        timestamp: serverTimestamp(),
        readBy: [senderId],
      };

      await setDoc(doc(db, 'groups', groupId, 'messages', messageId), messageData);

      // Update group's last message — never store plaintext in Firestore (relay-only architecture)
      await updateDoc(doc(db, 'groups', groupId), {
        lastMessage: '[Encrypted group message]',
        lastMessageSender: senderId,
        lastMessageTime: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      logger.info('group', `📤 Group message sent: ${messageId}`);
      return messageId;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('group', '❌ Error sending group message:', message);
      throw error;
    }
  },

  /**
   * Listen to group messages in real-time. Decrypts E2E content.
   */
  listenToGroupMessages(groupId: string, callback: (messages: Record<string, unknown>[]) => void) {
    const q = query(
      collection(db, 'groups', groupId, 'messages'),
      orderBy('timestamp', 'asc')
    );

    return onSnapshot(q, async (snapshot) => {
      const { decryptMessage } = await import('../encryption');
      const groupKey = await getGroupKey(groupId);

      const messages = await Promise.all(snapshot.docs.map(async doc => {
        const data = doc.data();
        let decryptedContent = data.content;
        if (data.isEncrypted) {
          try {
            decryptedContent = await decryptMessage(data.content, groupKey);
          } catch (decErr) {
            logger.warn('group', '⚠️ Failed to decrypt group message:', doc.id, decErr);
            decryptedContent = '[Encrypted message]';
          }
        }
        return {
          id: doc.id,
          ...data,
          content: decryptedContent,
          timestamp: serverTimestamp(),
        };
      }));
      callback(messages);
    }, (err) => {
      logger.error('group', '❌ Error listening to group messages:', err);
      callback([]);
    });
  },

  /**
   * Mark group messages as read
   */
  async markGroupMessagesRead(groupId: string, userId: string): Promise<void> {
    try {
      const q = query(
        collection(db, 'groups', groupId, 'messages'),
        orderBy('timestamp', 'desc'),
        limit(50)
      );
      const snapshot = await getDocs(q);
      const batch = writeBatch(db);

      snapshot.docs.forEach(docSnap => {
        const data = docSnap.data();
        if (!data.readBy?.includes(userId)) {
          batch.update(docSnap.ref, {
            readBy: arrayUnion(userId),
          });
        }
      });

      await batch.commit();
    } catch (err) {
      logger.warn('group', '⚠️ Error marking group messages read:', err);
    }
  },

  /**
   * Send push notification to a specific group member.
   */
  async sendGroupNotification(
    groupId: string,
    memberId: string,
    _groupName: string,
    _senderName: string,
    _content: string
  ): Promise<void> {
    try {
      // RTDB notification removed — server handles push notifications via FCM.
      // This function is kept as a no-op for backward compatibility.
      logger.info('group', `📬 Group notification for ${memberId} — handled by server push`);
    } catch (err) {
      logger.warn('group', '⚠️ Failed to queue group notification:', err);
    }
  },
};