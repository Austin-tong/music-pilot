import type { TabKey } from '../lib/types';
import { MusicIcon, PlugIcon, PulseIcon, SyncIcon } from './Icons';

interface MobileDockProps {
  activeTab: TabKey;
  syncing: boolean;
  onSelectTab: (tab: TabKey) => void;
  onSync: () => void;
}

export function MobileDock({ activeTab, syncing, onSelectTab, onSync }: MobileDockProps) {
  return (
    <div className="mob-dock-wrap">
      <nav className="nav-pill glass" aria-label="移动端主导航">
        <button
          type="button"
          className={`nav-btn ${activeTab === 'vault' ? 'active' : ''}`}
          onClick={() => onSelectTab('vault')}
        >
          <MusicIcon />
          <span>音乐库</span>
        </button>
        <button
          type="button"
          className={`nav-btn ${activeTab === 'activity' ? 'active' : ''}`}
          onClick={() => onSelectTab('activity')}
        >
          <PulseIcon />
          <span>动态</span>
        </button>
        <button
          type="button"
          className={`nav-btn ${activeTab === 'connections' ? 'active' : ''}`}
          onClick={() => onSelectTab('connections')}
        >
          <PlugIcon />
          <span>连接</span>
        </button>
        <button
          type="button"
          className="mob-sync-circle"
          onClick={onSync}
          disabled={syncing}
          aria-label="立即同步"
        >
          <span className={syncing ? 'spinning' : ''}>
            <SyncIcon />
          </span>
        </button>
      </nav>
    </div>
  );
}
