import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './index.css';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('未找到控制台挂载节点 #root');
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>
);
