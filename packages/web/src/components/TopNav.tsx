import type { TabKey } from '../lib/types';
import { HeartIcon, MusicIcon, PlugIcon, PulseIcon, SyncIcon } from './Icons';

interface TopNavProps {
  activeTab: TabKey;
  syncing: boolean;
  onSelectTab: (tab: TabKey) => void;
  onSync: () => void;
}

export function TopNav({ activeTab, syncing, onSelectTab, onSync }: TopNavProps) {
  return (
    <header className="desk-top-bar">
      <div className="brand-chip glass">
        <span className="heart-orb">
          <HeartIcon />
        </span>
        <strong className="brand-name">music-pilot</strong>
      </div>

      <nav className="nav-pill glass" aria-label="主导航">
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
          <span>同步动态</span>
        </button>
        <button
          type="button"
          className={`nav-btn ${activeTab === 'connections' ? 'active' : ''}`}
          onClick={() => onSelectTab('connections')}
        >
          <PlugIcon />
          <span>平台连接</span>
        </button>
      </nav>

      <button type="button" className="sync-pill" onClick={onSync} disabled={syncing}>
        <span className={syncing ? 'spinning' : ''}>
          <SyncIcon />
        </span>
        <span>{syncing ? '同步中' : '立即同步'}</span>
      </button>
    </header>
  );
}
