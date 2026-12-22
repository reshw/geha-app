// 정산 알림톡의 버튼 주소는 /settlement?week=… 로 고정돼 있다 (승인된 템플릿).
// 게스트에게 보낼 때는 week 자리에 초대장 토큰(g.…)이 들어오므로, 로그인 화면을 거치지 않고 초대장으로 넘긴다.
import { Navigate, useSearchParams } from 'react-router-dom';

const SettlementEntry = ({ children }) => {
  const [params] = useSearchParams();
  const week = params.get('week') || '';
  return week.startsWith('g.') ? <Navigate to={`/g?t=${encodeURIComponent(week)}`} replace /> : children;
};

export default SettlementEntry;
