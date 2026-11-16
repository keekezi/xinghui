import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './shell';
import { App } from './App';
import './tokens.css';
import './app.css';
import './shell.css';
import './theme-studio.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
