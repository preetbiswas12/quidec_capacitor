import { useState, useRef, useEffect, memo } from 'react';
import type { ReactNode } from 'react';
import {
  X, Search, Bell, Trash2, MessageSquare, Play,
  FileText, ExternalLink, Download, Image as ImageIcon, Link as LinkIcon,
  Camera, Edit3, Check, ShieldAlert, LogOut, UserPlus,
} from 'lucide-react';
import { useNavigate } from 'react-router';
import { motion, AnimatePresence } from 'motion/react';
import { toast } from 'sonner';
import { useApp } from '../context/AppContext';
import Avatar from './Avatar';
import { loadMediaWithCache } from '../../utils/mediaUploadHandler';
import { blockUser } from '../../utils/privacySettingsManager';

interface Props {
  contactId: string;
  chatId: string;
  onClose: () => void;
  onSearchChat?: () => void;
}

type MediaTab = 'media' | 'docs' | 'links';

function ThumbnailImage({ fileId, user1, user2, mediaType = 'image' }: { fileId: string; user1: string; user2: string; mediaType?: string }) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadMediaWithCache(fileId, mediaType === 'video' ? 'video' : 'image', user1, user2)
      .then(url => { if (!cancelled) setSrc(url); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [fileId, user1, user2, mediaType]);

  if (!src) return <div className="w-full h-full bg-wa-secondary/30 animate-pulse" />;
  return (
    <div className="relative w-full h-full">
      {mediaType === 'video' ? (
        <video src={src} className="w-full h-full object-cover" muted preload="metadata" />
      ) : (
        <img src={src} alt="media" className="w-full h-full object-cover" />
      )}
      {mediaType === 'video' && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/30">
          <Play size={20} className="text-white drop-shadow-md" fill="white" />
        </div>
      )}
    </div>
  );
}

function ContactInfo({ contactId, chatId, onClose, onSearchChat }: Props) {
  const _navigate = useNavigate();
  const { contacts, messages, updateContact, updateGroupInfo, addGroupMembers, removeGroupMember, leaveGroup, currentUser, mutedChats, toggleMuteChat } = useApp();
  const contact = contacts.find(c => c.id === contactId);
  const isMuted = mutedChats.includes(contactId);
  const [mediaTab, setMediaTab] = useState<MediaTab>('media');
  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  const [resolvedLightboxUrl, setResolvedLightboxUrl] = useState<string | null>(null);
  const [editingGroupName, setEditingGroupName] = useState(false);
  const [groupNameEdit, setGroupNameEdit] = useState('');
  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionEdit, setDescriptionEdit] = useState('');
  const [showAddMembers, setShowAddMembers] = useState(false);
  const [addMemberSearch, setAddMemberSearch] = useState('');
  const groupIconInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!lightboxImage) { setResolvedLightboxUrl(null); return; }
    if (lightboxImage.startsWith('blob:') || lightboxImage.startsWith('data:')) {
      setResolvedLightboxUrl(lightboxImage);
      return;
    }
    loadMediaWithCache(lightboxImage, 'image', currentUser?.userId || '', contactId)
      .then(url => setResolvedLightboxUrl(url))
      .catch(() => setResolvedLightboxUrl(null));
  }, [lightboxImage, currentUser, contactId]);

  if (!contact) return null;

  const handleGroupIconSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target?.result as string;
      updateContact(contactId, { avatar: dataUrl });
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const _saveGroupName = () => {
    if (groupNameEdit.trim()) updateContact(contactId, { name: groupNameEdit.trim() });
    setEditingGroupName(false);
  };

  // Pull real media/links/docs from this chat's messages
  const chatMessages = messages[chatId] || [];
  const mediaMessages = chatMessages.filter(m => (m.type === 'image' || m.type === 'video') && m.imageUrl);
  const docMessages   = chatMessages.filter(m => m.type === 'document');
  const linkMessages  = chatMessages.filter(m => m.type === 'link');
  const totalShared   = mediaMessages.length + docMessages.length + linkMessages.length;

  const tabDefs: { id: MediaTab; label: string; count: number }[] = [
    { id: 'media', label: 'Media', count: mediaMessages.length },
    { id: 'docs',  label: 'Docs',  count: docMessages.length },
    { id: 'links', label: 'Links', count: linkMessages.length },
  ];

  return (
    <div className="h-full flex flex-col bg-wa-main overflow-y-auto no-scrollbar pb-12">

      {/* ── Header ── */}
      <div className="flex items-center gap-4 px-4 py-4 pt-safe bg-wa-header flex-shrink-0 border-b border-wa-border/10">
        <button
          onClick={onClose}
          className="text-wa-header-icon hover:text-wa-primary p-2 -ml-2 rounded-full hover:bg-white/5 transition-colors"
        >
          <X size={20} />
        </button>
        <span className="text-wa-primary" style={{ fontWeight: 700, fontSize: '1.1rem' }}>
          {contact.isGroup ? 'Group Info' : 'Contact Info'}
        </span>
      </div>

      {/* ── Profile ── */}
      <div className="flex flex-col items-center py-10 px-6 bg-wa-header/20 border-b border-wa-border/10">
        <div className="relative group">
          <Avatar src={contact.avatar} name={contact.name} color={contact.avatarColor} size={120} isOnline={!contact.isGroup && contact.isOnline} />
          {contact.isGroup && (
            <>
              <input ref={groupIconInputRef} type="file" accept="image/*" className="hidden" onChange={handleGroupIconSelect} />
              <button
                onClick={() => groupIconInputRef.current?.click()}
                className="absolute bottom-1 right-1 w-10 h-10 bg-wa-accent rounded-full flex items-center justify-center border-[3px] border-wa-main hover:bg-wa-accent/90 transition-all shadow-xl active:scale-90"
              >
                <Camera size={18} className="text-white" />
              </button>
            </>
          )}
        </div>

        <div className="mt-6 text-center">
          {contact.isGroup && editingGroupName ? (
            <div className="flex items-center justify-center gap-2">
              <input
                value={groupNameEdit}
                onChange={e => setGroupNameEdit(e.target.value)}
                className="bg-wa-secondary text-wa-primary rounded-lg px-3 py-1 outline-none border border-wa-accent text-center font-bold"
                style={{ fontSize: '1.2rem' }}
                maxLength={30}
                autoFocus
              />
              <button onClick={async () => {
                if (groupNameEdit.trim() && groupNameEdit !== contact.name) {
                  await updateGroupInfo(contactId, { name: groupNameEdit.trim() }, currentUser?.userId);
                }
                setEditingGroupName(false);
              }} className="w-8 h-8 bg-wa-accent rounded-full flex items-center justify-center">
                <Check size={14} className="text-white" />
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-center gap-2">
              <h2 className="text-wa-primary" style={{ fontSize: '1.6rem', fontWeight: 800, letterSpacing: '-0.5px' }}>
                {contact.name}
              </h2>
              {contact.isGroup && (
                <button onClick={() => { setGroupNameEdit(contact.name); setEditingGroupName(true); }} className="text-wa-text-muted hover:text-wa-primary p-1">
                  <Edit3 size={16} />
                </button>
              )}
            </div>
          )}
          {!contact.isGroup && (
            <p className="text-wa-text-muted mt-1 font-medium" style={{ fontSize: '1rem' }}>@{contact.userId}</p>
          )}
          {contact.isGroup && !editingGroupName && (
            <p className="text-wa-accent mt-1 font-bold" style={{ fontSize: '0.85rem' }}>
              {contact.members?.length} MEMBERS
            </p>
          )}
        </div>

        {/* Flat Action Buttons */}
        <div className="flex gap-8 mt-8 justify-center">
          {!contact.isGroup && (
            <>
              <ActionButton icon={<MessageSquare size={24} />} label="Message" onClick={onClose} />
            </>
          )}
          <ActionButton
            icon={<Search size={24} />}
            label="Search"
            onClick={() => { onClose(); onSearchChat?.(); }}
          />
        </div>
      </div>

      {/* ── About / Description ── */}
      <div className="px-5 py-6 border-b border-wa-border/10">
        {contact.isGroup && editingGroupName ? (
          <div className="flex items-center gap-2">
            <input
              value={groupNameEdit}
              onChange={e => setGroupNameEdit(e.target.value)}
              className="flex-1 bg-wa-secondary text-wa-primary rounded-lg px-3 py-2 outline-none border border-wa-accent"
              style={{ fontSize: '0.95rem' }}
              maxLength={30}
              autoFocus
            />
            <button onClick={async () => {
              if (groupNameEdit.trim() && groupNameEdit !== contact.name) {
                await updateGroupInfo(contactId, { name: groupNameEdit.trim() }, currentUser?.userId);
              }
              setEditingGroupName(false);
            }} className="w-9 h-9 bg-wa-accent rounded-full flex items-center justify-center">
              <Check size={16} className="text-white" />
            </button>
          </div>
        ) : contact.isGroup && editingDescription ? (
          <div>
            <input
              value={descriptionEdit}
              onChange={e => setDescriptionEdit(e.target.value)}
              className="w-full bg-wa-secondary text-wa-primary rounded-lg px-3 py-2 outline-none border border-wa-accent"
              style={{ fontSize: '0.95rem' }}
              maxLength={100}
              autoFocus
            />
            <div className="flex gap-2 mt-2">
              <button onClick={async () => {
                if (descriptionEdit !== contact.about) {
                  await updateGroupInfo(contactId, { description: descriptionEdit.trim() }, currentUser?.userId);
                }
                setEditingDescription(false);
              }} className="px-4 py-1.5 bg-wa-accent text-white rounded-lg text-sm">Save</button>
              <button onClick={() => setEditingDescription(false)} className="px-4 py-1.5 bg-wa-secondary text-wa-text-muted rounded-lg text-sm">Cancel</button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between mb-2">
              <p className="text-wa-accent" style={{ fontSize: '0.75rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '1px' }}>
                {contact.isGroup ? 'DESCRIPTION' : 'ABOUT'}
              </p>
              {contact.isGroup && (
                <button onClick={() => { setDescriptionEdit(contact.about); setEditingDescription(true); }} className="text-wa-text-muted hover:text-wa-primary">
                  <Edit3 size={14} />
                </button>
              )}
            </div>
            <p className="text-wa-primary leading-relaxed" style={{ fontSize: '1rem' }}>{contact.about || 'No description provided.'}</p>
            {!contact.isGroup && (
              <p className="text-wa-text-muted mt-2" style={{ fontSize: '0.8rem' }}>
                {contact.isOnline ? 'Active now' : contact.lastSeen}
              </p>
            )}
          </>
        )}
      </div>

      {/* ── Group Members ── */}
      {contact.isGroup && (
        <div className="px-5 py-6 border-b border-wa-border/10">
          <div className="flex items-center justify-between mb-3">
            <p className="text-wa-accent" style={{ fontSize: '0.75rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '1px' }}>
              {contact.members?.length || 0} MEMBERS
            </p>
            <button
              onClick={() => setShowAddMembers(true)}
              className="flex items-center gap-1 text-wa-accent text-sm font-medium"
            >
              <UserPlus size={14} />
              Add
            </button>
          </div>
          <div className="space-y-1">
            {contact.members?.map((memberId: string) => {
              const member = contacts.find(c => c.id === memberId);
              const isCurrentUser = memberId === currentUser?.userId;
              return (
                <div key={memberId} className="flex items-center gap-3 py-2">
                  <Avatar src={member?.avatar || null} name={member?.name || 'Unknown'} color={member?.avatarColor || '#8696A0'} size={36} isOnline={member?.isOnline} />
                  <div className="flex-1 min-w-0">
                    <p className="text-wa-primary text-sm font-medium truncate">
                      {member?.name || memberId}
                      {isCurrentUser && <span className="text-wa-text-muted font-normal"> (You)</span>}
                    </p>
                    {member?.isOnline && (
                      <p className="text-wa-accent text-xs">online</p>
                    )}
                  </div>
                  {!isCurrentUser && contact.members!.length > 2 && (
                    <button
                      onClick={async () => {
                        if (window.confirm(`Remove ${member?.name || memberId} from the group?`)) {
                          if (currentUser) await removeGroupMember(contactId, memberId, currentUser.userId);
                        }
                      }}
                      className="text-wa-text-muted hover:text-red-400 p-1"
                      title="Remove from group"
                    >
                      <X size={16} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Add Members overlay ── */}
      {showAddMembers && (
        <div className="fixed inset-0 bg-black/50 flex items-end z-50">
          <motion.div
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', damping: 28, stiffness: 300 }}
            className="w-full bg-wa-main rounded-t-2xl p-4 max-h-[70vh] flex flex-col"
          >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-wa-primary font-bold">Add Members</h3>
              <button onClick={() => { setShowAddMembers(false); setAddMemberSearch(''); }} className="text-wa-text-muted p-1">
                <X size={20} />
              </button>
            </div>
            <div className="flex items-center gap-2 bg-wa-header rounded-xl px-4 py-2 mb-3">
              <Search size={16} className="text-wa-text-muted" />
              <input
                type="text"
                value={addMemberSearch}
                onChange={e => setAddMemberSearch(e.target.value)}
                placeholder="Search contacts"
                className="flex-1 bg-transparent outline-none text-wa-primary placeholder-wa-text-muted"
                style={{ fontSize: '0.9rem' }}
                autoFocus
              />
            </div>
            <div className="flex-1 overflow-y-auto">
              {contacts
                .filter(c => !c.isGroup && !contact.members?.includes(c.id) && c.name.toLowerCase().includes(addMemberSearch.toLowerCase()))
                .map(contact => (
                  <button
                    key={contact.id}
                    onClick={async () => {
                      if (currentUser) await addGroupMembers(contactId, [contact.id], currentUser.userId);
                      setShowAddMembers(false);
                      setAddMemberSearch('');
                    }}
                    className="w-full flex items-center gap-3 px-2 py-3 hover:bg-wa-secondary/50 transition-colors text-left"
                  >
                    <Avatar src={contact.avatar} name={contact.name} color={contact.avatarColor} size={40} isOnline={contact.isOnline} />
                    <div className="flex-1 min-w-0">
                      <p className="text-wa-primary text-sm font-medium">{contact.name}</p>
                      <p className="text-wa-text-muted text-xs">{contact.userId}</p>
                    </div>
                    <UserPlus size={16} className="text-wa-accent" />
                  </button>
                ))}
              {contacts.filter(c => !c.isGroup && !contact.members?.includes(c.id)).length === 0 && (
                <div className="text-center py-8 text-wa-text-muted text-sm">
                  All contacts are already in this group
                </div>
              )}
            </div>
          </motion.div>
        </div>
      )}

      {/* ── Media, Docs & Links ── */}
      <div className="px-5 py-6 border-b border-wa-border/10">
        <p className="text-wa-primary mb-4" style={{ fontWeight: 700, fontSize: '0.95rem' }}>
          Media, links and docs
        </p>

        {totalShared > 0 ? (
          <>
            {/* Tab bar */}
            <div className="flex gap-1 mb-4 bg-wa-secondary/30 rounded-xl p-1">
              {tabDefs.map(tab => (
                <button
                  key={tab.id}
                  onClick={() => setMediaTab(tab.id)}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold transition-colors ${
                    mediaTab === tab.id
                      ? 'bg-wa-accent text-white'
                      : 'text-wa-text-muted hover:text-wa-primary'
                  }`}
                >
                  {tab.label}
                  <span className="ml-1 opacity-70">({tab.count})</span>
                </button>
              ))}
            </div>

            {/* Tab content */}
            <div className="max-h-64 overflow-y-auto no-scrollbar">
              {mediaTab === 'media' && (
                mediaMessages.length > 0 ? (
                  <div className="grid grid-cols-3 gap-1.5">
                    {mediaMessages.map(m => (
                      <button
                        key={m.id}
                        className="aspect-square rounded-lg overflow-hidden bg-wa-secondary/20"
                        onClick={() => setLightboxImage(m.imageUrl ?? null)}
                      >
                        <ThumbnailImage fileId={m.imageUrl ?? ''} user1={currentUser?.userId || ''} user2={contactId} mediaType={m.type} />
                      </button>
                    ))}
                  </div>
                ) : (
                  <EmptyState icon={<ImageIcon size={32} />} message="No media shared yet" />
                )
              )}

              {mediaTab === 'docs' && (
                docMessages.length > 0 ? (
                  <div className="space-y-2">
                    {docMessages.map(m => (
                      <div key={m.id} className="flex items-center gap-3 p-3 bg-wa-secondary/20 rounded-xl">
                        <div className="w-10 h-10 rounded-lg bg-wa-accent/20 flex items-center justify-center flex-shrink-0">
                          <FileText size={20} className="text-wa-accent" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-wa-primary text-sm font-medium truncate">{m.fileName || 'Document'}</p>
                          <p className="text-wa-text-muted text-xs">{m.fileSize || 'Unknown size'}</p>
                        </div>
                        <button
                          onClick={async () => {
                            if (!m.imageUrl) { toast.info('Document not available'); return; }
                            try {
                              const url = await loadMediaWithCache(m.imageUrl, 'image', currentUser?.userId || '', contactId);
                              const a = document.createElement('a');
                              a.href = url;
                              a.download = m.fileName || 'document';
                              a.click();
                            } catch { toast.error('Failed to download document'); }
                          }}
                          className="text-wa-text-muted hover:text-wa-accent p-1 rounded-full hover:bg-wa-accent/10 transition-colors flex-shrink-0"
                          aria-label="Download document"
                        >
                          <Download size={18} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <EmptyState icon={<FileText size={32} />} message="No documents shared yet" />
                )
              )}

              {mediaTab === 'links' && (
                linkMessages.length > 0 ? (
                  <div className="space-y-2">
                    {linkMessages.map(m => (
                      <div key={m.id} className="flex items-center gap-3 p-3 bg-wa-secondary/20 rounded-xl">
                        <div className="w-10 h-10 rounded-lg bg-wa-accent/20 flex items-center justify-center flex-shrink-0">
                          <LinkIcon size={20} className="text-wa-accent" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="text-wa-primary text-sm font-medium truncate">{m.linkUrl || 'Link'}</p>
                          <p className="text-wa-text-muted text-xs">{m.linkTitle || ''}</p>
                        </div>
                        <button
                          onClick={() => {
                            if (m.linkUrl) window.open(m.linkUrl, '_blank', 'noopener,noreferrer');
                          }}
                          className="text-wa-text-muted hover:text-wa-accent p-1 rounded-full hover:bg-wa-accent/10 transition-colors flex-shrink-0"
                          aria-label="Open link"
                        >
                          <ExternalLink size={18} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <EmptyState icon={<LinkIcon size={32} />} message="No links shared yet" />
                )
              )}
            </div>
          </>
        ) : (
          <div className="text-center py-6">
            <div className="flex justify-center gap-4 mb-3">
              <div className="w-10 h-10 rounded-full bg-wa-secondary/30 flex items-center justify-center">
                <ImageIcon size={18} className="text-wa-text-muted" />
              </div>
              <div className="w-10 h-10 rounded-full bg-wa-secondary/30 flex items-center justify-center">
                <FileText size={18} className="text-wa-text-muted" />
              </div>
              <div className="w-10 h-10 rounded-full bg-wa-secondary/30 flex items-center justify-center">
                <LinkIcon size={18} className="text-wa-text-muted" />
              </div>
            </div>
            <p className="text-wa-text-muted text-sm">No shared content yet</p>
          </div>
        )}
      </div>

      {/* ── Integrated Settings Row ── */}
      <div className="px-5 py-2">
        <div className="flex items-center justify-between py-4 border-b border-wa-border/10">
          <div className="flex items-center gap-4">
            <Bell size={20} className="text-wa-text-muted" />
            <span className="text-wa-primary font-medium">Mute notifications</span>
          </div>
          <div onClick={() => toggleMuteChat(contactId)} className={`relative w-11 h-5 rounded-full transition-colors cursor-pointer ${isMuted ? 'bg-wa-accent' : 'bg-wa-secondary'}`}>
            <motion.div animate={{ x: isMuted ? 24 : 2 }} className="absolute top-0.5 w-4 h-4 rounded-full bg-white shadow-sm" />
          </div>
        </div>
        
        <div
          onClick={async () => {
            if (!currentUser) return;
            try {
              await blockUser(currentUser.userId, contact.userId);
              toast.success(`Blocked ${contact.name}`);
            } catch {
              toast.error('Failed to block user');
            }
          }}
          className="flex items-center gap-4 py-4 border-b border-wa-border/10 text-red-500 cursor-pointer hover:bg-wa-secondary/30 transition-colors"
        >
          <ShieldAlert size={20} />
          <span className="font-medium">Block {contact.name}</span>
        </div>

        {contact.isGroup ? (
          <div
            onClick={async () => {
              if (window.confirm('Are you sure you want to leave this group?')) {
                await leaveGroup(contactId);
                onClose();
              }
            }}
            className="flex items-center gap-4 py-4 text-red-500 cursor-pointer hover:bg-wa-secondary/30 transition-colors"
          >
            <LogOut size={20} />
            <span className="font-medium">Leave Group</span>
          </div>
        ) : (
          <div
            onClick={() => {
              toast.info('Delete chat', {
                description: 'Chat deletion feature coming soon!',
              });
            }}
            className="flex items-center gap-4 py-4 text-red-500 cursor-pointer hover:bg-wa-secondary/30 transition-colors"
          >
            <Trash2 size={20} />
            <span className="font-medium">Delete chat</span>
          </div>
        )}
      </div>

      {/* ── Image Lightbox ── */}
      <AnimatePresence>
        {lightboxImage && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-[200] bg-black/90 flex flex-col" onClick={() => setLightboxImage(null)}>
            <div className="flex items-center justify-end p-3 gap-2">
              <button onClick={(e) => {
                e.stopPropagation();
                if (!resolvedLightboxUrl) return;
                const a = document.createElement('a');
                a.href = resolvedLightboxUrl;
                a.download = 'photo.jpg';
                a.click();
              }} className="text-white p-1 rounded-full hover:bg-white/10" aria-label="Download photo">
                <Download size={22} />
              </button>
              <button onClick={() => setLightboxImage(null)} className="text-white p-1 rounded-full hover:bg-white/10" aria-label="Close photo viewer">
                <X size={24} />
              </button>
            </div>
            <div className="flex-1 flex items-center justify-center p-4">
              {resolvedLightboxUrl ? (
                <img src={resolvedLightboxUrl} alt="fullscreen" className="max-w-full max-h-full rounded-2xl shadow-2xl" style={{ objectFit: 'contain' }} onClick={e => e.stopPropagation()} />
              ) : (
                <div className="w-16 h-16 border-4 border-white/30 border-t-white rounded-full animate-spin" />
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function ActionButton({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} className="flex flex-col items-center gap-2 group active:opacity-60 transition-opacity">
      <div className="w-12 h-12 rounded-full flex items-center justify-center text-wa-accent bg-wa-accent/10 border border-wa-accent/20 group-hover:bg-wa-accent/20 transition-colors">
        {icon}
      </div>
      <span className="text-wa-text-muted font-bold" style={{ fontSize: '0.72rem', letterSpacing: '0.3px' }}>{label.toUpperCase()}</span>
    </button>
  );
}

function EmptyState({ icon, message }: { icon: ReactNode; message: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-8 text-wa-text-muted">
      <div className="mb-3 opacity-50">{icon}</div>
      <p className="text-sm">{message}</p>
    </div>
  );
}

export default memo(ContactInfo);