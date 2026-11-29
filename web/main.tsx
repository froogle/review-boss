import './styles.css';
import './themes.css'; // after styles.css: theme blocks override its :root

import { createRoot } from 'react-dom/client';

import { App } from './App';

const root = document.querySelector('#root');
if (!root) throw new Error('index.html has no #root element');
createRoot(root).render(<App />);
