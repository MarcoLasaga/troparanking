import { lazy, Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import LandingPage from './pages/LandingPage';
import NotFoundPage from './pages/NotFoundPage';
import { Spinner } from './components/ui/Spinner';

const BoardPage = lazy(() => import('./pages/BoardPage'));
const BoardsPage = lazy(() => import('./pages/BoardsPage'));
const JoinPage = lazy(() => import('./pages/JoinPage'));
const SignInPage = lazy(() => import('./pages/SignInPage'));
const PrivacyPage = lazy(() => import('./pages/PrivacyPage'));
const TermsPage = lazy(() => import('./pages/TermsPage'));

export default function App() {
  return (
    <Suspense fallback={<div className="flex h-dvh items-center justify-center"><Spinner /></div>}>
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/boards" element={<BoardsPage />} />
        <Route path="/b/:boardId" element={<BoardPage />} />
        <Route path="/join/:token" element={<JoinPage />} />
        <Route path="/signin" element={<SignInPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Suspense>
  );
}
