import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { applyTheme, getThemePref } from './lib.js';
import './styles.css';

applyTheme(getThemePref()); // before the first paint: no flash of the wrong theme

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
