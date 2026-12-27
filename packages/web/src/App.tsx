import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, runSync } from './lib/api';
import { formatUserFacingMessage } from './lib/labels';
import { TopBar, type PageRoute } from './components/TopBar';
import { ToastContainer, type ToastMessage, type ToastTone } from './components/Toast';
import { TrackDetailDrawer } from './components/TrackDetailDrawer';
import { VaultPage } from './pages/VaultPage';
import { ConnectionsPage } from './pages/ConnectionsPage';
import { ActivityPage } from './pages/ActivityPage';

function readRouteFromLocation(): PageRoute {
  const path = window.location.pathname;
  if (path === '/connections' || path.startsWith('/connections/')) {
    return 'connections';
  }
  if (path === '/activity' || path.startsWith('/activity/')) {
    return 'activity';
  }
  return 'vault';
}

function routeToPath(route: PageRoute): string {
  if (route === 'connections') {
    return '/connections';
  }
  if (route === 'activity') {
    return '/activity';
  }
  return '/';
}

export function App() {
  const [activePage, setActivePage] = useState<PageRoute>(() => readRouteFromLocation());
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncStatusText, setSyncStatusText] = useState('就绪');
  const [refreshToken, setRefreshToken] = useState(0);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastIdRef = useRef(1);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback(
    (tone: ToastTone, text: string) => {
      const sanitizedText = formatUserFacingMessage(text);
      const id = toastIdRef.current++;
      setToasts((prev) => [...prev.slice(-3), { id, tone, text: sanitizedText }]);
      window.setTimeout(() => {
        dismissToast(id);
      }, 4500);
    },
    [dismissToast]
  );

  useEffect(() => {
    const onPopState = () => {
      setActivePage(readRouteFromLocation());
      setSelectedTrackId(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleNavigate = (page: PageRoute) => {
    setActivePage(page);
    setSelectedTrackId(null);
    const nextPath = routeToPath(page);
    if (window.location.pathname !== nextPath) {
      window.history.pushState(null, '', nextPath);
    }
  };

  const handleMutated = useCallback(() => {
    setRefreshToken((prev) => prev + 1);
  }, []);

  const handleRunSync = async () => {
    setIsSyncing(true);
    setSyncStatusText('正在同步…');
    try {
      const result = await runSync();
      if (result.status === 'no_sources_registered') {
        setSyncStatusText('待接入源平台');
        notify('info', result.message ?? '当前未注册可用的源平台适配器');
      } else if (result.status === 'no_connected_sources') {
        setSyncStatusText('未连接源平台');
        notify('info', '当前没有已连接的源平台账号，请先在「平台连接」完成授权。');
      } else if (result.status === 'aborted') {
        setSyncStatusText('同步已暂停');
        notify('error', '目标平台授权已过期，本次同步已安全暂停。');
      } else {
        setSyncStatusText('刚刚已同步');
        notify('success', `同步完成，已处理 ${result.batches.length} 个批次。`);
      }
      handleMutated();
    } catch (err) {
      setSyncStatusText('同步失败');
      notify('error', err instanceof ApiError ? err.message : '触发立即同步失败');
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F8FA] text-slate-900">
      <TopBar
        activePage={activePage}
        onNavigate={handleNavigate}
        isSyncing={isSyncing}
        syncStatusText={syncStatusText}
        onRunSync={() => void handleRunSync()}
      />

      <main className="mx-auto max-w-[1280px] px-5 py-6">
        {activePage === 'vault' && (
          <VaultPage refreshToken={refreshToken} onSelectTrack={setSelectedTrackId} />
        )}
        {activePage === 'connections' && (
          <ConnectionsPage refreshToken={refreshToken} onNotify={notify} />
        )}
        {activePage === 'activity' && (
          <ActivityPage
            refreshToken={refreshToken}
            onSelectTrack={setSelectedTrackId}
            onNotify={notify}
            onMutated={handleMutated}
          />
        )}
      </main>

      <TrackDetailDrawer
        trackId={selectedTrackId}
        onClose={() => setSelectedTrackId(null)}
        onMutated={handleMutated}
        onNotify={notify}
      />

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
