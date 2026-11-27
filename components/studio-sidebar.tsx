'use client';

import { createContext, useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Bell, ChevronDown, Clock3, Coins, LoaderCircle, LogOut, Menu, PanelLeftClose, PanelLeftOpen, Plus, UserRound, X } from 'lucide-react';
import { HISTORY_FILTERS, isStudioJobVisible, type HistoryFilter, type WorkspaceView } from '@/lib/studio-jobs.mjs';
import { readRailCollapsed, setRailCollapsed, subscribeToPreferences } from '@/lib/studio-preferences';
import { Brand } from '@/components/brand';
import { ThemeToggle } from '@/components/theme-toggle';

const StudioProfile = createContext<string | undefined>(undefined);
export const browserNotificationChange = 'toolstack-browser-notification-change';

export function StudioProfileProvider({ email, children }: { email?: string; children: React.ReactNode }) {
  return <StudioProfile.Provider value={email}>{children}</StudioProfile.Provider>;
}

export type HistoryEntry = {
  id: string;
  label: string;
  createdAt?: string;
  dateLabel: string;
  status: string;
  statusLabel: string;
  statusClass: string;
  clipCount: number;
};

export type ActivityEntry = { id: number; jobId: string; message: string; timestamp: string; read: boolean };

type SidebarProps = {
  creditsRemaining: number | null;
  history: HistoryEntry[];
  loading: boolean;
  activity: ActivityEntry[];
  activeView: WorkspaceView;
  selectedJob: string | null;
  signingOut: boolean;
  onNewUpload: () => void;
  onHistory: () => void;
  onSelectJob: (id: string) => void;
  onRead: (id?: number) => void;
  onSignOut: () => void;
};

type Section = 'history' | 'notifications';

const browserStatus = {
  default: 'Browser alerts can be enabled with “Notify me when ready” on an active job.',
  granted: 'Browser alerts enabled for jobs you follow in this tab.',
  denied: 'Browser alerts blocked. Job updates still appear here.',
  unsupported: 'Browser alerts are unavailable. Job updates still appear here.',
};

function readBrowserPermission(): keyof typeof browserStatus {
  return 'Notification' in window ? Notification.permission : 'unsupported';
}

function subscribeToBrowserPermission(onChange: () => void) {
  let active = true;
  let permission: PermissionStatus | undefined;
  navigator.permissions?.query({ name: 'notifications' }).then((status) => {
    if (!active) return;
    permission = status;
    permission.addEventListener('change', onChange);
    onChange();
  }).catch(() => { /* Focus and the permission request can still update the status. */ });
  window.addEventListener('focus', onChange);
  window.addEventListener(browserNotificationChange, onChange);
  return () => {
    active = false;
    permission?.removeEventListener('change', onChange);
    window.removeEventListener('focus', onChange);
    window.removeEventListener(browserNotificationChange, onChange);
  };
}

export function StudioSidebar(props: SidebarProps) {
  const email = useContext(StudioProfile);
  const collapsed = useSyncExternalStore(subscribeToPreferences, readRailCollapsed, () => false);
  const permission = useSyncExternalStore(subscribeToBrowserPermission, readBrowserPermission, () => 'default' as const);
  const [openSection, setOpenSection] = useState<Section | null>('history');
  const [filter, setFilter] = useState<HistoryFilter>('All');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const drawerId = useId();
  const unread = props.activity.reduce((count, event) => count + Number(!event.read), 0);
  const visibleHistory = props.history.filter((job) => isStudioJobVisible(job, 'history', filter));
  const historyById = new Map(props.history.map((job) => [job.id, job]));

  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 768px)');
    function closeOnDesktop(event: MediaQueryListEvent) {
      if (event.matches) drawer.current?.close();
    }
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, []);

  function openDrawer() {
    drawer.current?.showModal();
    setDrawerOpen(true);
  }

  function toggleNotifications(compact: boolean) {
    if (compact) {
      setRailCollapsed(false);
      setOpenSection('notifications');
    } else {
      setOpenSection(openSection === 'notifications' ? null : 'notifications');
    }
  }

  const panel = {
    ...props,
    email,
    openSection,
    filter,
    setFilter,
    toggleNotifications,
    unread,
    visibleHistory,
    historyById,
    permission,
    onNewUpload() {
      drawer.current?.close();
      props.onNewUpload();
    },
    onHistory() {
      if (!drawer.current?.open && collapsed) setRailCollapsed(false);
      setOpenSection('history');
      drawer.current?.close();
      props.onHistory();
    },
    onSelectJob(id: string) {
      drawer.current?.close();
      props.onSelectJob(id);
    },
    onSignOut() {
      drawer.current?.close();
      props.onSignOut();
    },
  };

  return <>
    <aside className="studio-sidebar studio-sidebar-desktop" aria-label="Studio sidebar">
      <div className="sidebar-header">
        <Brand />
        <button type="button" className="header-icon-button sidebar-collapse" aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-expanded={!collapsed} onClick={() => setRailCollapsed(!collapsed)}>
          {collapsed ? <PanelLeftOpen size={18} aria-hidden="true" /> : <PanelLeftClose size={18} aria-hidden="true" />}
        </button>
      </div>
      <SidebarPanel {...panel} compact={collapsed} />
    </aside>
    <header className="studio-mobile-header">
      <button type="button" className="header-icon-button" aria-label="Open studio menu" aria-haspopup="dialog" aria-controls={drawerId} aria-expanded={drawerOpen} onClick={openDrawer}>
        <Menu size={21} aria-hidden="true" />
      </button>
      <Brand />
    </header>
    <dialog ref={drawer} id={drawerId} className="studio-drawer" aria-label="Studio menu" onClose={() => setDrawerOpen(false)} onClick={(event) => {
      if (event.target === event.currentTarget) event.currentTarget.close();
    }}>
      <div className="studio-sidebar">
        <div className="sidebar-header"><Brand /><button type="button" className="header-icon-button" aria-label="Close studio menu" onClick={() => drawer.current?.close()}><X size={20} aria-hidden="true" /></button></div>
        <SidebarPanel {...panel} compact={false} />
      </div>
    </dialog>
  </>;
}

type PanelProps = Omit<SidebarProps, 'history'> & {
  email?: string;
  compact: boolean;
  openSection: Section | null;
  toggleNotifications: (compact: boolean) => void;
  filter: HistoryFilter;
  setFilter: (filter: HistoryFilter) => void;
  unread: number;
  visibleHistory: HistoryEntry[];
  historyById: Map<string, HistoryEntry>;
  permission: keyof typeof browserStatus;
};

function SidebarPanel({ email, compact, openSection, toggleNotifications, filter, setFilter, loading, activity, unread, visibleHistory, historyById, permission, activeView, selectedJob, signingOut, onNewUpload, onHistory, onSelectJob, onRead, onSignOut, creditsRemaining }: PanelProps) {
  const id = useId();
  const creditLabel = creditsRemaining === null ? 'Credits unavailable' : `${creditsRemaining} ${creditsRemaining === 1 ? 'credit' : 'credits'} remaining`;
  const showHistory = !compact && openSection === 'history';
  const showActivity = !compact && openSection === 'notifications';
  const notificationsLabel = unread ? `Notifications, ${unread} unread` : 'Notifications';

  return <>
    <nav className="sidebar-nav" aria-label="Studio navigation">
      <button type="button" className="sidebar-action sidebar-upload" title="New upload" aria-label="New upload" aria-current={activeView === 'upload' || undefined} onClick={onNewUpload}>
        <Plus size={19} aria-hidden="true" /><span className="sidebar-text">New upload</span>
      </button>
      <button type="button" className="sidebar-action" title="History" aria-label="History" aria-current={activeView === 'history' || undefined} onClick={onHistory}>
        <Clock3 size={18} aria-hidden="true" /><span className="sidebar-text">History</span>
      </button>
      <div id={`${id}-history`} className="sidebar-section" hidden={!showHistory}>
        <div className="sidebar-filters" role="group" aria-label="Filter history by status">
          {HISTORY_FILTERS.map((option) => <button key={option} type="button" aria-pressed={filter === option} onClick={() => setFilter(option)}>{option}</button>)}
        </div>
        {!visibleHistory.length && <p className="sidebar-message">{loading ? 'Loading jobs…' : filter === 'All' ? 'Your videos will appear here.' : `No ${filter.toLowerCase()} jobs.`}</p>}
        <ul className="sidebar-list">
          {visibleHistory.map((job) => <li key={job.id}>
            <button type="button" className="sidebar-list-item" title={job.label} aria-current={selectedJob === job.id ? true : undefined} onClick={() => onSelectJob(job.id)}>
              <strong className="sidebar-item-label">{job.label}</strong>
              <span className="sidebar-item-meta"><time dateTime={job.createdAt}>{job.dateLabel}</time><span>{job.clipCount} {job.clipCount === 1 ? 'clip' : 'clips'}</span></span>
              <span className={`job-status ${job.statusClass}`}>{job.statusLabel}</span>
            </button>
          </li>)}
        </ul>
      </div>
      <button type="button" className="sidebar-action sidebar-notifications" title={notificationsLabel} aria-label={notificationsLabel} aria-expanded={showActivity} aria-controls={`${id}-notifications`} onClick={() => toggleNotifications(compact)}>
        <Bell size={18} aria-hidden="true" /><span className="sidebar-text">Notifications</span>{unread > 0 && <span className="sidebar-unread" aria-hidden="true">{unread}</span>}<ChevronDown size={15} className="sidebar-chevron sidebar-text" aria-hidden="true" />
      </button>
      <div id={`${id}-notifications`} className="sidebar-section" hidden={!showActivity}>
        <p className="sidebar-message sidebar-browser-status">{browserStatus[permission]}</p>
        <button type="button" className="sidebar-mark-read" disabled={!unread} onClick={() => onRead()}>Mark all as read</button>
        {!activity.length && <p className="sidebar-message">No job updates yet.</p>}
        <ul className="sidebar-list">
          {activity.map((event) => {
            const job = historyById.get(event.jobId);
            return <li key={event.id}>
              <button type="button" className="sidebar-list-item" data-unread={!event.read || undefined} disabled={!job} onClick={() => { onRead(event.id); onSelectJob(event.jobId); }}>
                <strong>{event.message}</strong>
                <span className="sidebar-item-label" title={job?.label}>{job?.label || 'Video job'}</span>
                <time className="sidebar-item-meta" dateTime={event.timestamp}>{new Date(event.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
              </button>
            </li>;
          })}
        </ul>
      </div>
    </nav>
    <footer className="sidebar-footer">
      <div className="sidebar-profile" title={creditLabel} aria-label={creditLabel} role="status">
        <span className="sidebar-avatar" aria-hidden="true"><Coins size={17} /></span>
        <span className="sidebar-text sidebar-item-label">{creditLabel}</span>
      </div>
      <div className="sidebar-profile" title={email || 'Signed-in profile'}>
        <span className="sidebar-avatar" aria-hidden="true">{email ? email[0].toUpperCase() : <UserRound size={17} />}</span>
        <span className="sidebar-text sidebar-item-label">{email || 'Signed-in profile'}</span>
      </div>
      <ThemeToggle inSidebar />
      <button type="button" className="sidebar-action" aria-label={signingOut ? 'Signing out…' : 'Sign out'} title="Sign out" disabled={signingOut} onClick={onSignOut}>
        {signingOut ? <LoaderCircle size={18} className="spin" aria-hidden="true" /> : <LogOut size={18} aria-hidden="true" />}<span className="sidebar-text">{signingOut ? 'Signing out…' : 'Sign out'}</span>
      </button>
    </footer>
  </>;
}
