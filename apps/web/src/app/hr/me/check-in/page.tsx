'use client';

import { useEffect, useState } from 'react';
import { useT } from '@/lib/locale-context';
import { useDepot } from '@/lib/depot-context';

import { FaceCapture } from '@/components/hr/face-capture';
import { PreciseLocationNotice } from '@/components/hr/precise-location-notice';
import { OfflineQueueBanner } from '@/components/offline-queue-banner';
import { useToast } from '@/components/toast';
import { Button, Card, SectionHeader } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { currentPosition, geoReason } from '@/lib/geo';
import { altitudeOf, compassHeading, watchCompass } from '@/lib/photo-meta';
import {
  ATTENDANCE_STATUS_LABEL,
  fmtTime,
  type Attendance,
  type AttendanceStatus,
} from '@/lib/hr';
import { runOrQueue } from '@/lib/offline-queue';

type Mode = 'in' | 'out';

/**
 * Resolve the device GPS position (needed for the attendance geofence).
 *
 * Both refusal messages are passed in rather than translated here: this is a plain
 * function and a hook has no business in one — and both strings DO reach the employee,
 * so leaving them hardcoded was not an option either.
 */
function getPosition(messages: {
  noGps: string;
  allowGps: string;
  mocked: string;
}): Promise<{ lat: number; lng: number; accuracyM?: number; altitudeM?: number; locationChecked?: boolean }> {
  // Through the shared `currentPosition`: it falls back to the coarse provider, which is the
  // only one an employee who granted "Perkiraan" (Android 12+) has. A precise-only request
  // on that phone times out and the employee is told to grant an already-granted permission
  // — a check-in they cannot complete because of a message that is not true.
  //
  // The accuracy goes with the punch and nothing is refused here: whether the depot is fenced,
  // and whether a fix that rough can pass its fence, is the server's call.
  return currentPosition({ precise: true }).then(
    ({ coords: { latitude: lat, longitude: lng, accuracy, altitude }, mockChecked }) => ({
      lat,
      lng,
      altitudeM: altitudeOf({ altitude }),
      locationChecked: mockChecked || undefined,
      // Only a real one: the DTO refuses a negative accuracy, and a refusal is final in the queue.
      accuracyM: Number.isFinite(accuracy) && accuracy >= 0 ? Math.round(accuracy) : undefined,
    }),
    (err: unknown) => {
      const reason = geoReason(err);
      if (reason === 'mocked') throw new Error(messages.mocked);
      throw new Error(reason === 'unsupported' ? messages.noGps : messages.allowGps);
    },
  );
}

/** CA-1-74: LATE and PENDING are not successes, and were painted as one. */
const RESULT_TONE: Partial<Record<AttendanceStatus, string>> = {
  PRESENT: 'text-[color:var(--success)]',
  LATE: 'text-[color:var(--warning)]',
  PENDING: 'text-[color:var(--warning)]',
  ABSENT: 'text-[color:var(--danger)]',
};

export default function MeCheckInPage() {
  const { t } = useT();
  useEffect(() => watchCompass(), []);
  const { toast } = useToast();
  const { selected, depots, scopedId } = useDepot();
  // Who you punch for is the depot you work at TODAY, which for someone lent out is not the one
  // on their contract. Saying it here is what makes a lent employee notice before they punch.
  const workDepot = selected ?? depots.find((d) => d.id === scopedId) ?? null;
  const [mode, setMode] = useState<Mode>('in');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Attendance | null>(null);

  // `live` is the on-device capture gate: it keeps a black or covered frame from being sent
  // at all. It is NOT sent to the server — a verdict the caller fills in themselves cannot
  // be an anti-spoofing control there (B-7); the face match is.
  async function punch(dataUrl: string, live: boolean) {
    if (!live) {
      toast(t('hrFix.checkIn.faceUnsure'), 'error');
      return;
    }
    setBusy(true);
    try {
      const at = await getPosition({
        noGps: t('hrFix.checkIn.noGps'),
        allowGps: t('hrFix.checkIn.allowGps'),
        mocked: t('errors.geo.mocked'),
      });
      // Offline keeps the punch on the device with its capture time. A quick sync still
      // counts normally; one that sits here too long is held for HR to approve.
      const sent = await runOrQueue<Attendance>({
        kind: 'hrPunch',
        payload: { mode, image: dataUrl, ...at, headingDeg: compassHeading() },
      });
      if (sent.outcome === 'queued') {
        setResult(null);
        toast(t('hrFix.checkIn.offlineQueued'));
        return;
      }
      setResult(sent.result);
      toast(mode === 'in' ? t('hrFix.checkIn.inOk') : t('hrFix.checkIn.outOk'));
    } catch (e) {
      toast(
        e instanceof ApiError
          ? e.message
          : e instanceof Error
            ? e.message
            : t('hrFix.checkIn.failed'),
        'error',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md space-y-5 px-4 py-6">
      <SectionHeader title={t('hrFix.checkIn.title')} />
      {workDepot && (
        <p className="text-sm text-muted" data-testid="work-depot">
          {t('hrFix.checkIn.todayDepot', { name: workDepot.name })}
        </p>
      )}

      <OfflineQueueBanner />

      {/* With the HR fence off nothing else tells a phone on "Perkiraan" (2026-11-25). */}
      <PreciseLocationNotice />

      {/*
        * CA-1-77 — which of these is selected was said in colour alone. A screen reader
        * announced two identical buttons, so an employee using one could not tell whether
        * they were about to punch IN or OUT — on the screen that files the record their
        * pay is computed from. `aria-pressed` is what makes a toggle a toggle.
        */}
      <div className="flex gap-2" role="group" aria-label={t('hrFix.checkIn.title')}>
        <Button
          variant={mode === 'in' ? 'primary' : 'secondary'}
          className="flex-1"
          aria-pressed={mode === 'in'}
          onClick={() => setMode('in')}
        >
          {t('hrFix.checkIn.checkIn')}
        </Button>
        <Button
          variant={mode === 'out' ? 'primary' : 'secondary'}
          className="flex-1"
          aria-pressed={mode === 'out'}
          onClick={() => setMode('out')}
        >
          {t('hrFix.checkIn.checkOut')}
        </Button>
      </div>

      <Card className="p-5">
        <FaceCapture onCapture={punch} disabled={busy} />
        <p className="text-center text-xs text-muted">{t('hrFix.checkIn.photoConsent')}</p>
      </Card>

      {result && (
        <Card className="p-4 text-center">
          {/*
            * CA-1-74 — the answer to "did my punch count", in words and in the right colour.
            *
            * It printed `result.status` raw, so an employee standing at the door read
            * "PENDING" or "LATE" — database values, in English — and it printed them GREEN
            * whatever they said. PENDING is the one that matters: an offline punch whose
            * device clock could not be trusted counts as nothing until HR decides, and it
            * looked exactly like a successful check-in.
            */}
          <p className={`font-bold ${RESULT_TONE[result.status] ?? 'text-[color:var(--success)]'}`}>
            {t(ATTENDANCE_STATUS_LABEL[result.status])}
          </p>
          <p className="text-sm text-muted">
            {t('hrFix.checkIn.inAt', { at: fmtTime(result.checkInAt) })}
            {result.checkOutAt ? t('hrFix.checkIn.outAt', { at: fmtTime(result.checkOutAt) }) : ''}
            {result.lateMinutes > 0 ? t('hrFix.checkIn.lateBy', { n: result.lateMinutes }) : ''}
          </p>
        </Card>
      )}
    </div>
  );
}
