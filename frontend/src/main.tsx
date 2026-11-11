import { setApiMessageFormatter } from './api';
import { uiText } from './i18n';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { StudioProvider } from './store';
import App from './App';
import './styles.css';
import './commercial.css';
import './brand-image.css';

import { initializeLanguage } from './i18n';
initializeLanguage();
setApiMessageFormatter(uiText);
ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><StudioProvider><App /></StudioProvider></React.StrictMode>);
