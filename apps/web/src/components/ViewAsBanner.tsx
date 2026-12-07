import { useNavigate } from 'react-router-dom';
import { post } from '../lib/api';
import { useAuth } from '../lib/auth';

/** Shown across the top whenever an admin is "viewing as" another user, with one-click exit. */
export function ViewAsBanner() {
  const { me, reload } = useAuth();
  const nav = useNavigate();
  if (!me?.impersonating) return null;
  const exit = async () => {
    try {
      await post('/api/admin/view-as/stop');
    } catch {
      /* fall through to reload regardless */
    }
    await reload();
    nav('/');
  };
  return (
    <div className="viewas-banner" role="status">
      <span>
        Viewing as <b>{me.user.fullName}</b>
        {me.user.professional ? ` · ${me.user.professional.kind.replace(/_/g, ' ')}` : ''} — you're seeing their access and data.
      </span>
      <button className="btn sm" onClick={exit}>
        Exit view as
      </button>
    </div>
  );
}
