import { Activity, Disc3, Link2, Loader2, RefreshCw } from 'lucide-react';

export type PageRoute = 'vault' | 'connections' | 'activity';

interface TopBarProps {
  activePage: PageRoute;
  onNavigate: (page: PageRoute) => void;
  isSyncing: boolean;
  syncStatusText: string;
  onRunSync: () => void;
}

const NAV_ITEMS: Array<{ id: PageRoute; label: string; icon: typeof Disc3 }> = [
  { id: 'vault', label: '统一音乐库', icon: Disc3 },
  { id: 'connections', label: '平台连接', icon: Link2 },
  { id: 'activity', label: '同步动态', icon: Activity }
];

export function TopBar({
  activePage,
  onNavigate,
  isSyncing,
  syncStatusText,
  onRunSync
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white">
      <div className="mx-auto flex h-14 max-w-[1280px] items-center justify-between gap-4 px-5">
        <div className="flex items-center gap-6">
          <div className="flex items-center gap-2.5 select-none">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-[#0A58CA] text-white shadow-xs">
              <Disc3 className="h-4 w-4" aria-hidden="true" />
            </div>
            <span className="text-[15px] font-semibold tracking-tight text-slate-900">
              Music Pilot
            </span>
          </div>

          <nav aria-label="主导航" className="flex items-center gap-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activePage === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onNavigate(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  data-testid={`nav-${item.id}`}
                  className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-blue-50 text-[#0A58CA]'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-3">
          <div
            className="hidden items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs text-slate-600 sm:flex"
            data-testid="sync-status-indicator"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                isSyncing ? 'bg-[#0A58CA]' : 'bg-emerald-500'
              }`}
              aria-hidden="true"
            />
            <span>{syncStatusText}</span>
          </div>

          <button
            type="button"
            onClick={onRunSync}
            disabled={isSyncing}
            data-testid="sync-now-button"
            aria-label="立即同步"
            className="inline-flex items-center gap-1.5 rounded-md bg-[#0A58CA] px-3.5 py-1.5 text-sm font-medium text-white shadow-xs transition-colors hover:bg-[#084298] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isSyncing ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{isSyncing ? '同步中…' : '立即同步'}</span>
          </button>
        </div>
      </div>
    </header>
  );
}
