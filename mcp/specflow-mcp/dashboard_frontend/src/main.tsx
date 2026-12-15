import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { App } from './App';
import { BoardPage } from './pages/BoardPage';
import { SpecDetailPage } from './pages/SpecDetailPage';
import { WorkspaceDashboard, Specifications, WorkspaceDetail, WorkspacePrompts, WorkspaceTestRedirect } from './WorkspaceDashboard';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <BrowserRouter>
    <Routes>
      <Route element={<WorkspaceDashboard />}>
        <Route path="/" element={<Specifications />} />
        <Route path="/prompts" element={<WorkspacePrompts />} />
        <Route path="/specs/:specId" element={<WorkspaceDetail />} />
        <Route path="/specs/:specId/dev" element={<WorkspaceDetail dev />} />
        <Route path="/specs/:specId/dev/:repoId" element={<WorkspaceDetail dev />} />
        <Route path="/specs/:specId/e2e" element={<WorkspaceDetail e2e />} />
        <Route path="/specs/:specId/test" element={<WorkspaceTestRedirect />} />
      </Route>
      <Route element={<App />}>
        <Route path="/legacy" element={<BoardPage />} />
        <Route path="/repos/:repoId/specs/:ticketId" element={<SpecDetailPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  </BrowserRouter>
);
