import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

const page = (document.body.dataset.page as 'popup' | 'sidepanel' | 'onboarding') ?? 'popup';
const root = document.getElementById('root');
if (!root) throw new Error('Missing #root');
createRoot(root).render(
  <React.StrictMode>
    <App mode={page} />
  </React.StrictMode>,
);
