import React, { useState, useEffect } from 'react';
import { 
  ShieldCheck, Clock, CheckCircle2, Circle, 
  Download, AlertCircle, RefreshCw, ArrowLeft, ExternalLink, MessageSquare, User,
  MinusCircle
} from 'lucide-react';
import { Ride, RideStatus, STATUS_SEQUENCE, STATUS_LABELS } from '../../types';
import { apiFetch, useRealtimeRideStream } from '../../lib/api';
import { formatDateTime, formatDuration, downloadSingleRidePdf, getTimeRemaining } from '../../lib/pdf';
import { CompanyLogoIcon } from '../common/Logo';
import { useBranding } from '../../lib/BrandingContext';

interface AdminTrackViewProps {
  token: string;
}

export default function AdminTrackView({ token }: AdminTrackViewProps) {
  const { companyName } = useBranding();
  const [ride, setRide] = useState<Ride | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const { lastUpdate, connectionStatus } = useRealtimeRideStream({ token });

  const loadAdminTrackData = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await apiFetch(`/api/track/${token}`);
      if (res.role !== 'admin' || !res.ride) {
        throw new Error('This tracking link is not configured for admin monitor access.');
      }
      setRide(res.ride);
    } catch (err: any) {
      setError(err.message || 'Invalid admin tracking link.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAdminTrackData();
  }, [token]);

  useEffect(() => {
    if (lastUpdate && ride && lastUpdate.rideId === ride.id) {
      loadAdminTrackData();
    }
  }, [lastUpdate]);

  if (loading && !ride) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6 text-slate-800">
        <div className="w-10 h-10 border-3 border-slate-900 border-t-transparent rounded-full animate-spin mb-3" />
        <p className="text-sm font-semibold text-slate-600">Loading Authoritative Admin Monitor...</p>
      </div>
    );
  }

  if (error && !ride) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6 text-center">
        <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mb-3">
          <AlertCircle className="w-6 h-6" />
        </div>
        <h2 className="text-lg font-bold text-slate-900">Tracking Link Unavailable</h2>
        <p className="text-xs text-slate-500 mt-1 max-w-xs">{error}</p>
        <a
          href="/"
          className="mt-4 px-4 py-2 bg-slate-900 text-white rounded-xl text-xs font-semibold inline-block"
        >
          Go to Dashboard
        </a>
      </div>
    );
  }

  if (!ride) return null;

  const statusLabel = STATUS_LABELS[ride.currentStatus] || ride.currentStatus;

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col font-sans pb-16">
      
      {/* Header */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-20 shadow-xs">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 py-3.5 flex items-center justify-between">
          <div className="flex items-center gap-3.5">
            <CompanyLogoIcon size={46} />
            <div>
              <span className="font-black text-slate-900 text-base tracking-tight block leading-tight">
                {companyName}
              </span>
              <span className="text-[11px] text-slate-500 font-semibold uppercase tracking-wider block">
                Admin Monitor • Res {ride.reservationId}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-100 text-[11px] font-medium text-slate-700">
              <span className={`w-2 h-2 rounded-full ${connectionStatus === 'connected' ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500 animate-ping'}`} />
              <span>{connectionStatus === 'connected' ? 'Live Monitor' : 'Reconnecting...'}</span>
            </div>

            <button
              onClick={() => downloadSingleRidePdf(ride)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-semibold shadow-xs transition"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download PDF</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-4xl mx-auto w-full px-4 sm:px-6 pt-6 space-y-6">
        
        {/* Passenger & Metadata Header Card */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xs font-mono font-bold px-2 py-0.5 rounded bg-slate-100 text-slate-800 border border-slate-200">
                  {ride.reservationId}
                </span>
                <span className={`text-xs font-bold px-2.5 py-0.5 rounded-full border ${
                  ride.currentStatus === 'done'
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-blue-50 text-blue-700 border-blue-200'
                }`}>
                  {statusLabel}
                </span>
              </div>
              <h1 className="text-2xl font-black text-slate-900 tracking-tight mt-1.5">
                {ride.passengerName}
              </h1>
              <p className="text-xs text-slate-500 font-mono mt-0.5">
                {ride.passengerEmail}
              </p>
            </div>

            <div className="text-left sm:text-right border-t sm:border-t-0 pt-3 sm:pt-0 border-slate-100">
              <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider block">
                Created Timestamp
              </span>
              <span className="text-xs font-mono text-slate-800 font-medium block mt-0.5">
                {formatDateTime(ride.createdAt)}
              </span>
              <span className="text-[11px] font-semibold text-emerald-600 uppercase tracking-wider block mt-1.5">
                Tracking Link Status
              </span>
              <span className="text-xs font-mono text-emerald-900 font-semibold block">
                Permanent Active Link
              </span>
              {ride.completedAt && (
                <>
                  <span className="text-[11px] font-semibold text-emerald-600 uppercase tracking-wider block mt-2">
                    Completed Timestamp
                  </span>
                  <span className="text-xs font-mono text-emerald-800 font-medium block mt-0.5">
                    {formatDateTime(ride.completedAt)}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Authoritative Status Timeline Table */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-5 sm:p-6 shadow-xs space-y-5">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-[#0c2459] flex items-center gap-2">
                <Clock className="w-4 h-4 text-[#0d3b8c]" />
                <span>Complete Status Timeline & Durations</span>
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Authoritative start, end, and duration logs permanently retained in the database.
              </p>
            </div>
          </div>

          <div className="flex flex-col">
            {STATUS_SEQUENCE.map((statusKey, index) => {
              const event = (ride.events || []).find(e => e.status === statusKey);
              const isCurrent = ride.currentStatus === statusKey;
              const isRideDone = ride.currentStatus === 'done';
              const isDoneStage = statusKey === 'done';

              const recordedTime = event?.startedAt || (isDoneStage && isRideDone && ride.completedAt ? ride.completedAt : undefined);
              const hasTimestamp = !!recordedTime;
              const isNotRecorded = isRideDone && !hasTimestamp;

              const isActiveStage = isCurrent && !isRideDone;
              const isCompletedStage = hasTimestamp && !isActiveStage;
              const isLast = index === STATUS_SEQUENCE.length - 1;

              const prevStatusKey = index > 0 ? STATUS_SEQUENCE[index - 1] : null;
              const prevEvent = prevStatusKey ? (ride.events || []).find(e => e.status === prevStatusKey) : null;
              const prevRecorded = prevEvent?.startedAt || (prevStatusKey === 'done' && isRideDone && ride.completedAt ? ride.completedAt : undefined);
              const prevLineClass = prevStatusKey === ride.currentStatus && !isRideDone
                ? 'bg-blue-300'
                : prevRecorded
                ? 'bg-emerald-300'
                : 'bg-slate-200';
              const currLineClass = isActiveStage
                ? 'bg-blue-300'
                : isCompletedStage
                ? 'bg-emerald-300'
                : 'bg-slate-200';

              return (
                <div key={statusKey} className="flex items-stretch gap-3 sm:gap-3.5">
                  {/* Left Vertical Progression Track */}
                  <div className="w-7 sm:w-8 shrink-0 flex flex-col items-center">
                    {index > 0 ? (
                      <div className={`w-0.5 h-4 ${prevLineClass}`} />
                    ) : (
                      <div className="h-4" />
                    )}

                    <div
                      className={`w-7 h-7 sm:w-8 sm:h-8 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                        isActiveStage
                          ? 'bg-[#0c2459] text-white ring-4 ring-blue-100'
                          : isCompletedStage
                          ? 'bg-emerald-600 text-white'
                          : isNotRecorded
                          ? 'bg-white border border-slate-300 text-slate-400'
                          : 'bg-white border border-slate-300 text-slate-300'
                      }`}
                    >
                      {isActiveStage ? (
                        <div className="w-2.5 h-2.5 rounded-full bg-white" />
                      ) : isCompletedStage ? (
                        <CheckCircle2 className="w-4 h-4" />
                      ) : isNotRecorded ? (
                        <MinusCircle className="w-4 h-4" />
                      ) : (
                        <Circle className="w-3.5 h-3.5" />
                      )}
                    </div>

                    {!isLast && (
                      <div className={`w-0.5 flex-1 min-h-3 ${currLineClass}`} />
                    )}
                  </div>

                  {/* Individual Stage Card */}
                  <div className={`flex-1 min-w-0 ${!isLast ? 'pb-3' : ''}`}>
                    <div
                      className={`rounded-xl border px-4 py-3.5 sm:px-5 sm:py-4 transition-colors ${
                        isActiveStage
                          ? 'bg-[#dbeafe] border-[#6094ef]'
                          : isCompletedStage
                          ? 'bg-emerald-50/90 border-emerald-300'
                          : isNotRecorded
                          ? 'bg-slate-200/70 border-slate-300'
                          : 'bg-slate-200/65 border-slate-300'
                      }`}
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4">
                        <div className="min-w-0">
                          <span
                            className={`text-[13px] block leading-snug ${
                              isActiveStage
                                ? 'font-bold text-[#0c2459]'
                                : isCompletedStage
                                ? 'font-bold text-slate-900'
                                : 'font-semibold text-slate-700'
                            }`}
                          >
                            {index + 1}. {STATUS_LABELS[statusKey]}
                          </span>
                          {hasTimestamp ? (
                            <span className={`text-[11px] font-mono tabular-nums block mt-0.5 ${isActiveStage ? 'text-[#0d3b8c]' : 'text-slate-500'}`}>
                              Started: {formatDateTime(recordedTime)}
                            </span>
                          ) : isNotRecorded ? (
                            <span className="text-[11px] text-slate-400 italic block mt-0.5">
                              Not recorded in audit log
                            </span>
                          ) : null}
                        </div>

                        <div className="sm:text-right shrink-0">
                          {hasTimestamp ? (
                            <div className="space-y-1">
                              <div className={`text-xs font-mono tabular-nums ${isActiveStage ? 'text-[#0c2459] font-semibold' : 'text-slate-700'}`}>
                                {event?.endedAt ? `Ended: ${formatDateTime(event.endedAt)}` : isDoneStage ? formatDateTime(recordedTime) : 'Completed'}
                              </div>
                              {event?.endedAt && event.durationSeconds !== undefined && event.status !== 'done' && (
                                <div className="text-[11px] font-bold text-slate-800 bg-slate-100 border border-slate-200/80 px-2 py-0.5 rounded-md inline-block tabular-nums">
                                  Duration: {formatDuration(event.durationSeconds)}
                                </div>
                              )}
                            </div>
                          ) : isCurrent ? (
                            <span className="inline-block text-[11px] font-bold text-[#0c2459] bg-blue-100/90 px-2.5 py-1 rounded-md border border-blue-200">
                              Active Stage
                            </span>
                          ) : isNotRecorded ? (
                            <span className="text-xs text-slate-400 italic">
                              Not recorded
                            </span>
                          ) : (
                            <span className="text-xs font-medium text-slate-500">
                              Pending
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Driver Note Display */}
                      {event?.comment && (
                        <div className="mt-3 p-2.5 rounded-lg bg-amber-50/90 border border-amber-200/80 text-xs text-amber-950 flex items-start gap-2">
                          <MessageSquare className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                          <div className="min-w-0">
                            <span className="font-bold text-[11px] text-amber-900 flex flex-wrap items-center gap-1">
                              <span>Driver Comment</span>
                              {event.driverName && <span className="font-normal text-amber-800">({event.driverName})</span>}:
                            </span>
                            <p className="text-xs text-amber-950 font-normal leading-relaxed mt-0.5 break-words">{event.comment}</p>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

      </main>
    </div>
  );
}
