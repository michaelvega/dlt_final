import { Routes, Route, NavLink } from 'react-router-dom';
import Agent from './pages/Agent.jsx';
import DatasetLearningV2 from './pages/DatasetLearningV2.jsx';
import SyntheticData from './pages/SyntheticData.jsx';

export default function App() {
  return (
    <div className="app">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <span className="brand-text">
            <span className="brand-line">Procept</span>
            <span className="brand-sub">Foundry</span>
          </span>
        </div>
        <nav className="sidebar-nav">
          <NavLink to="/" end className="sidebar-link"><span className="nav-idx">01</span>Agent</NavLink>
          <NavLink to="/dataset-learning" className="sidebar-link"><span className="nav-idx">02</span>Dataset Learning</NavLink>
          <NavLink to="/synthetic-data" className="sidebar-link"><span className="nav-idx">03</span>Synthetic Data</NavLink>
        </nav>
      </aside>
      <main className="main">
        <Routes>
          <Route path="/" element={<Agent />} />
          <Route path="/run/:dir" element={<Agent />} />
          <Route path="/dataset-learning" element={<DatasetLearningV2 />} />
          <Route path="/synthetic-data" element={<SyntheticData />} />
        </Routes>
      </main>
    </div>
  );
}
