import React, { useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  CheckCircle2,
  Download,
  Loader2,
  Smartphone,
  Volume2,
  X,
} from 'lucide-react';
import { Button } from './ui';
import { useI18n } from '../utils/i18nContext';
import { usePWAInstall } from '../hooks/usePWAInstall';
import type { PushUiState } from '../services/pushNotificationsClient';

interface PushAlertControlCardProps {
  variant?: 'settings' | 'popover' | 'banner';
  pushState: PushUiState;
  soundEnabled: boolean;
  onEnablePush: () => Promise<void>;
  onTestPushAndVoice: () => Promise<{ ok: boolean; error?: string }>;
  onDismissBanner?: () => void;
}

export const PushAlertControlCard: React.FC<PushAlertControlCardProps> = ({
  variant = 'settings',
  pushState,
  soundEnabled,
  onEnablePush,
  onTestPushAndVoice,
  onDismissBanner,
}) => {
  const { t } = useI18n();
  const { canPromptInstall, requiresIOSHomeScreenGuide, promptInstall } = usePWAInstall();
  const [enabling, setEnabling] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const handleEnable = async () => {
    setEnabling(true);
    setFeedback(null);
    try {
      await onEnablePush();
    } finally {
      setEnabling(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await onTestPushAndVoice();
      if (res.ok) {
        setFeedback({ type: 'ok', text: t.pushAlerts.testSentSuccess });
      } else {
        setFeedback({ type: 'err', text: res.error || t.pushAlerts.testSentFail });
      }
    } finally {
      setTesting(false);
    }
  };

  const statusText =
    pushState === 'active'
      ? t.pushAlerts.statusActive
      : pushState === 'muted'
      ? t.pushAlerts.statusMuted
      : pushState === 'permission-denied'
      ? t.pushAlerts.statusBlocked
      : pushState === 'ios-install-required'
      ? t.pushAlerts.statusIosInstall
      : pushState === 'unsupported'
      ? t.pushAlerts.statusUnsupported
      : t.pushAlerts.statusNeedsPermission;

  const statusToneClass =
    pushState === 'active'
      ? 'border-primary/35 bg-primary/10 text-primary'
      : pushState === 'permission-denied' || pushState === 'unsupported'
      ? 'border-danger/35 bg-danger/10 text-danger'
      : 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300';

  if (variant === 'banner') {
    const showIosGuide = pushState === 'ios-install-required' || requiresIOSHomeScreenGuide;
    return (
      <div
        role="region"
        aria-label={t.pushAlerts.bannerTitle}
        className="mx-3 sm:mx-6 mt-3 rounded-card border border-primary/35 bg-primary/8 p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs"
      >
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="h-9 w-9 rounded-control bg-primary/15 border border-primary/25 text-primary flex items-center justify-center shrink-0">
            {showIosGuide ? <Smartphone className="h-4 w-4" /> : <BellRing className="h-4 w-4" />}
          </div>
          <div className="min-w-0 space-y-0.5 text-xs sm:text-sm">
            <p className="font-semibold text-foreground leading-snug">
              {t.pushAlerts.bannerTitle}
            </p>
            <p className="text-xs text-muted leading-relaxed">
              {showIosGuide ? t.pushAlerts.bannerIosBody : t.pushAlerts.bannerBody}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {!showIosGuide && pushState !== 'permission-denied' && (
            <Button
              type="button"
              tone="primary"
              disabled={enabling}
              onClick={handleEnable}
              className="min-h-10 px-3.5 text-xs whitespace-nowrap"
            >
              {enabling ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              ) : (
                <BellRing className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{enabling ? t.pushAlerts.enablingBtn : t.pushAlerts.enableBtn}</span>
            </Button>
          )}
          {canPromptInstall && (
            <Button
              type="button"
              tone="quiet"
              onClick={() => void promptInstall()}
              className="min-h-10 px-3 text-xs whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              <span>{t.pushAlerts.installAppBtn}</span>
            </Button>
          )}
          {onDismissBanner && (
            <button
              type="button"
              onClick={onDismissBanner}
              aria-label={t.pushAlerts.dismissBtn}
              className="inline-flex min-h-10 items-center justify-center gap-1 rounded-control border border-border/70 bg-surface px-2.5 text-xs font-medium text-muted hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5 shrink-0" />
              <span>{t.pushAlerts.dismissBtn}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const isCompact = variant === 'popover';

  return (
    <div
      className={`rounded-control border border-border/80 bg-background/60 ${
        isCompact ? 'p-3 space-y-2.5' : 'p-4 space-y-3'
      }`}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 text-xs sm:text-sm font-semibold text-foreground">
            <BellRing className="h-4 w-4 text-primary shrink-0" />
            <span className="truncate">{t.pushAlerts.title}</span>
          </div>
          <p className="text-[11px] sm:text-xs text-muted leading-relaxed">
            {t.pushAlerts.subtitle}
          </p>
        </div>

        <span
          className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap shrink-0 ${statusToneClass}`}
        >
          {pushState === 'active' ? (
            <CheckCircle2 className="h-3 w-3 shrink-0" />
          ) : (
            <AlertTriangle className="h-3 w-3 shrink-0" />
          )}
          <span>{statusText}</span>
        </span>
      </div>

      {(pushState === 'ios-install-required' || requiresIOSHomeScreenGuide) && (
        <p className="rounded-control border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] sm:text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
          {t.pushAlerts.iosInstallGuide}
        </p>
      )}

      {pushState === 'permission-denied' && (
        <p className="rounded-control border border-danger/35 bg-danger/10 px-3 py-2 text-[11px] sm:text-xs text-danger leading-relaxed">
          {t.pushAlerts.blockedHint}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {pushState !== 'active' &&
          pushState !== 'ios-install-required' &&
          pushState !== 'unsupported' &&
          pushState !== 'permission-denied' && (
            <Button
              type="button"
              tone="primary"
              disabled={enabling || !soundEnabled}
              onClick={handleEnable}
              className="min-h-10 sm:min-h-9 px-3 text-xs whitespace-nowrap"
            >
              {enabling ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              ) : (
                <BellRing className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{enabling ? t.pushAlerts.enablingBtn : t.pushAlerts.enableBtn}</span>
            </Button>
          )}

        <Button
          type="button"
          tone={pushState === 'active' ? 'primary' : 'quiet'}
          disabled={testing || !soundEnabled}
          onClick={handleTest}
          className="min-h-10 sm:min-h-9 px-3 text-xs whitespace-nowrap"
        >
          {testing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          ) : (
            <Volume2 className="h-3.5 w-3.5 shrink-0" />
          )}
          <span>{testing ? t.pushAlerts.testingBtn : t.pushAlerts.testBtn}</span>
        </Button>

        {canPromptInstall && (
          <Button
            type="button"
            tone="quiet"
            onClick={() => void promptInstall()}
            className="min-h-10 sm:min-h-9 px-3 text-xs whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5 shrink-0" />
            <span>{t.pushAlerts.installAppBtn}</span>
          </Button>
        )}
      </div>

      {feedback && (
        <p
          role="status"
          className={`text-[11px] sm:text-xs font-medium ${
            feedback.type === 'ok' ? 'text-primary' : 'text-danger'
          }`}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
};
