'use client';

import clsx from 'clsx';
import { useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/hooks/useTheme';
import { useThemeStore } from '@/store/themeStore';
import { useReaderStore } from '@/store/readerStore';
import { useQuotaStats } from '@/hooks/useQuotaStats';
import { useTranslation } from '@/hooks/useTranslation';
import { useUserActions } from '@/hooks/useUserActions';
import { navigateBackFromProfile } from '@/utils/nav';
import { isSupabaseConfigured } from '@/utils/supabase';
import LegalLinks from '@/components/LegalLinks';
import { Toast } from '@/components/Toast';
import ProfileHeader from './components/Header';
import UserInfo from './components/UserInfo';
import AccountActions from './components/AccountActions';
import StorageManager from './components/StorageManager';
import SharedLinksSection from './components/SharedLinksSection';
import { SyncPassphraseSection } from './components/SyncPassphraseSection';
import { SyncDevicesSection } from './components/SyncDevicesSection';
import { SyncCategoriesSection } from './components/SyncCategoriesSection';

const SELF_HOSTED_PLAN = {
  name: 'Self-Hosted',
  color: 'bg-base-300 text-base-content',
};

const ProfilePage = () => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { appService } = useEnv();
  const { token, user, refresh } = useAuth();
  const { safeAreaInsets, isRoundedWindow } = useThemeStore();

  const [showStorageManager, setShowStorageManager] = useState(false);
  const [showSharedLinksManager, setShowSharedLinksManager] = useState(false);
  const searchParams = useSearchParams();
  const [showSyncManager, setShowSyncManager] = useState(
    () => searchParams?.get('section') === 'sync',
  );

  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const {
    signingOut,
    handleLogout,
    handleResetPassword,
    handleUpdateEmail,
    handleConfirmDelete,
    handleDeleteAllBooks,
  } = useUserActions();

  useEffect(() => {
    if (!mounted || !isSupabaseConfigured) return;

    const isAuthenticated = user && token && appService;
    if (isAuthenticated || signingOut) return;

    const timer = setTimeout(() => {
      const redirect = searchParams?.get('redirect') || '/library';
      router.replace(`/auth?redirect=${encodeURIComponent(redirect)}`);
    }, 1000);

    return () => clearTimeout(timer);
  }, [mounted, user, token, appService, router, searchParams, signingOut]);

  useTheme({ systemUIVisible: false });

  const { userProfilePlan = 'free', customizationPurchased } = useQuotaStats();

  const handleGoBack = () => {
    if (showStorageManager) {
      setShowStorageManager(false);
      void refresh();
    } else if (showSharedLinksManager) {
      setShowSharedLinksManager(false);
    } else if (showSyncManager && searchParams?.get('section') !== 'sync') {
      setShowSyncManager(false);
    } else {
      const readerBeneath = Object.keys(useReaderStore.getState().viewStates).length > 0;
      navigateBackFromProfile(router, searchParams?.get('redirect'), readerBeneath);
    }
  };

  if (!mounted) {
    return null;
  }

  // Without a configured Supabase backend, still render sync settings directly.
  if (!isSupabaseConfigured && appService) {
    return (
      <div
        className={clsx(
          'bg-base-100 full-height inset-0 select-none overflow-hidden',
          appService?.hasRoundedWindow && isRoundedWindow && 'window-border rounded-window',
        )}
      >
        <div
          className='flex h-full w-full flex-col items-center overflow-y-auto'
          style={{ paddingTop: `${safeAreaInsets?.top || 0}px` }}
        >
          <ProfileHeader onGoBack={handleGoBack} />
          <div className='w-full min-w-60 max-w-4xl py-10'>
            <div className='sm:bg-base-200 overflow-hidden rounded-lg sm:p-6 sm:shadow-md'>
              <div className='flex flex-col gap-y-8 px-6'>
                <SyncCategoriesSection
                  userPlan={userProfilePlan}
                  customizationPurchased={customizationPurchased}
                />
                <LegalLinks />
              </div>
            </div>
          </div>
          <Toast />
        </div>
      </div>
    );
  }

  if (!user || !token || !appService) {
    return (
      <div className='mx-auto max-w-4xl px-4 py-8'>
        <div className='overflow-hidden rounded-lg shadow-md'>
          <div className='flex min-h-[300px] items-center justify-center p-6'>
            <div className='text-base-content animate-pulse'>{_('Loading profile...')}</div>
          </div>
        </div>
      </div>
    );
  }

  const avatarUrl = user?.user_metadata?.['picture'] || user?.user_metadata?.['avatar_url'];
  const userFullName = user?.user_metadata?.['full_name'] || '-';
  const userEmail = user?.email || '';

  return (
    <div
      className={clsx(
        'bg-base-100 full-height inset-0 select-none overflow-hidden',
        appService?.hasRoundedWindow && isRoundedWindow && 'window-border rounded-window',
      )}
    >
      <div
        className='flex h-full w-full flex-col items-center overflow-y-auto'
        style={{ paddingTop: `${safeAreaInsets?.top || 0}px` }}
      >
        <ProfileHeader onGoBack={handleGoBack} />
        <div className='w-full min-w-60 max-w-4xl py-10'>
          <div className='sm:bg-base-200 overflow-hidden rounded-lg sm:p-6 sm:shadow-md'>
            <div className='flex flex-col gap-y-8'>
              <div className='flex flex-col gap-y-8 px-6'>
                <UserInfo
                  avatarUrl={avatarUrl}
                  userFullName={userFullName}
                  userEmail={userEmail}
                  planDetails={SELF_HOSTED_PLAN}
                />
              </div>

              {showStorageManager ? (
                <div className='flex flex-col gap-y-8 px-6'>
                  <StorageManager key={user.id} />
                </div>
              ) : showSharedLinksManager ? (
                <div className='flex flex-col gap-y-8 px-6'>
                  <SharedLinksSection />
                </div>
              ) : showSyncManager ? (
                <div className='flex flex-col gap-y-8 px-6'>
                  <SyncCategoriesSection
                    userPlan={userProfilePlan}
                    customizationPurchased={customizationPurchased}
                  />
                  <SyncPassphraseSection />
                  <SyncDevicesSection />
                </div>
              ) : (
                <div className='flex flex-col gap-y-8 px-6'>
                  <AccountActions
                    userEmail={userEmail}
                    planName={_(SELF_HOSTED_PLAN.name)}
                    userPlan={userProfilePlan}
                    customizationPurchased={customizationPurchased}
                    iapAvailable={false}
                    onLogout={handleLogout}
                    onResetPassword={handleResetPassword}
                    onUpdateEmail={handleUpdateEmail}
                    onConfirmDelete={() =>
                      handleConfirmDelete(_('Failed to delete user. Please try again later.'))
                    }
                    onConfirmDeleteAllBooks={() =>
                      handleDeleteAllBooks(
                        _('All books deleted.'),
                        _('Failed to delete books. Please try again later.'),
                      )
                    }
                    onManageStorage={() => setShowStorageManager(true)}
                    onManageSharedLinks={() => setShowSharedLinksManager(true)}
                    onManageSync={() => setShowSyncManager(true)}
                  />
                </div>
              )}

              <LegalLinks />
            </div>
          </div>
        </div>
        <Toast />
      </div>
    </div>
  );
};

export default ProfilePage;
