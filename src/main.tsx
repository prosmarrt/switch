import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { registerProSmartServiceWorker } from './pwa';

createRoot(document.getElementById('root')!).render(<App />);

// Installed on a phone, the app opens from its own icon; the service worker keeps the shell
// available and the API always goes to the network.
if (import.meta.env.PROD) registerProSmartServiceWorker();
