import { BrowserRouter, Routes, Route } from 'react-router-dom';
import MainLayout from './components/common/MainLayout';
import HomePage from './pages/HomePage';
import PraisePage from './pages/PraisePage';
import GuestInvitePage from './pages/GuestInvitePage';
import SettlementEntry from './pages/SettlementEntry';
import KakaoCallback from './components/auth/KakaoCallback';
import ProfilePage from './pages/ProfilePage';
import SignupDemoPage from './pages/SignupDemoPage';
import JoinSpacePage from './pages/JoinSpacePage';
import TermsOfServicePage from './pages/TermsOfServicePage';
import PrivacyPolicyPage from './pages/PrivacyPolicyPage';
import ExpenseListPage from './pages/ExpenseListPage';
import ExpenseRequestPage from './pages/ExpenseRequestPage';
import MigrationPage from './pages/MigrationPage';
import CarpoolCreatePage from './pages/CarpoolCreatePage';

// 투어 관련
import { TourProvider } from './contexts/TourContext';
import TourOverlay from './components/tour/TourOverlay';

// 정산 페이지들
import SettlementPage from './pages/SettlementPage';
import SettlementSubmitPage from './pages/SettlementSubmitPage';
import ReceiptScanPage from './pages/ReceiptScanPage';
import SettlementSchedulePage from './pages/SettlementSchedulePage';
import TestDataPage from './pages/TestDataPage';

// 스페이스 관리 페이지들
import SpaceManagePage from './pages/SpaceManagePage';
import SpaceSettingsPage from './pages/SpaceSettingsPage';
import FeaturesManagePage from './pages/FeaturesManagePage';
import MemberManagePage from './pages/MemberManagePage';
import AlimtalkSettingsPage from './pages/AlimtalkSettingsPage';
import GuestPolicySettingsPage from './pages/GuestPolicySettingsPage';
import SettlementSettingsPage from './pages/SettlementSettingsPage';
import TransferManagerPage from './pages/TransferManagerPage';
import DataMigrationPage from './pages/DataMigrationPage';
import SuperAdminPage from './pages/SuperAdminPage';
import SlopesPage from './pages/SlopesPage';
import EmailTestPage from './pages/EmailTestPage';
import MorePage from './pages/MorePage';
import IntroductionPage from './pages/IntroductionPage';
import UserGuidePage from './pages/UserGuidePage';
import ReservationStatsPage from './pages/ReservationStatsPage';

// 바텐더 페이지들
import BartenderMenuPage from './pages/BartenderMenuPage';
import BartenderManagePage from './pages/BartenderManagePage';
import BartenderOrderListPage from './pages/BartenderOrderListPage';


function App() {
  return (
    <BrowserRouter>
      <TourProvider>
        <div className="min-h-screen bg-gray-50 w-full max-w-[600px] mx-auto">
          <TourOverlay />
          <Routes>
          {/* 게스트 초대장 (로그인 없음) */}
          <Route path="/g" element={<GuestInvitePage />} />

          {/* 하단 네비게이션이 있는 메인 페이지들 */}
          <Route element={<MainLayout />}>
            <Route path="/" element={<HomePage />} />
            <Route path="/settlement" element={<SettlementEntry><SettlementPage /></SettlementEntry>} />
            <Route path="/praise" element={<PraisePage />} />
            <Route path="/expenses" element={<ExpenseListPage />} />
            <Route path="/slopes" element={<SlopesPage />} />
            <Route path="/more" element={<MorePage />} />
          </Route>

          {/* 하단 네비게이션이 없는 독립 페이지들 */}
          <Route path="/auth/kakao/callback" element={<KakaoCallback />} />
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/signin" element={<SignupDemoPage />} />
          <Route path="/join" element={<JoinSpacePage />} />
          <Route path="/join/:code" element={<JoinSpacePage />} />
          <Route path="/expenses/request" element={<ExpenseRequestPage />} />
          <Route path="/settlement/new" element={<ReceiptScanPage />} />
          <Route path="/settlement/submit" element={<SettlementSubmitPage />} />
          <Route path="/settlement/schedule" element={<SettlementSchedulePage />} />
          <Route path="/test-data" element={<TestDataPage />} />
          <Route path="/terms" element={<TermsOfServicePage />} />
          <Route path="/privacy" element={<PrivacyPolicyPage />} />
          <Route path="/introduction" element={<IntroductionPage />} />
          <Route path="/user-guide" element={<UserGuidePage />} />
          <Route path="/reservation-stats" element={<ReservationStatsPage />} />
          <Route path="/migration" element={<MigrationPage />} />

          {/* 카풀 */}
          <Route path="/carpool/create" element={<CarpoolCreatePage />} />

          {/* 스페이스 관리 */}
          <Route path="/space/manage" element={<SpaceManagePage />} />
          <Route path="/space/settings" element={<SpaceSettingsPage />} />
          <Route path="/space/features" element={<FeaturesManagePage />} />
          <Route path="/space/members" element={<MemberManagePage />} />
          <Route path="/space/alimtalk" element={<AlimtalkSettingsPage />} />
          <Route path="/space/guestpolicy" element={<GuestPolicySettingsPage />} />
          <Route path="/space/settlement" element={<SettlementSettingsPage />} />
          <Route path="/space/migration" element={<DataMigrationPage />} />
          <Route path="/space/transfer-manager" element={<TransferManagerPage />} />
          
          {/* 슈퍼 어드민 */}
          <Route path="/super-admin" element={<SuperAdminPage />} />

          {/* 이메일 테스트 */}
          <Route path="/email-test" element={<EmailTestPage />} />

          {/* 바텐더 */}
          <Route path="/bartender/menu" element={<BartenderMenuPage />} />
          <Route path="/bartender/manage" element={<BartenderManagePage />} />
          <Route path="/bartender/orders" element={<BartenderOrderListPage />} />
          </Routes>
        </div>
      </TourProvider>
    </BrowserRouter>
  );
}

export default App;