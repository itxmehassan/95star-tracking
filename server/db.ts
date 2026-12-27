import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { 
  getFirestoreServer, 
  doc, 
  getDoc, 
  getDocs, 
  setDoc, 
  deleteDoc, 
  collection,
  sanitizeForFirestore,
  verifyFirestoreConnection,
  getFirestoreConfig
} from './firestore';
import { getSupabaseClient, isSupabaseConfigured, verifySupabaseConnection } from './supabase';

export type RideStatus = 
  | 'created'
  | 'getting_ready'
  | 'on_the_way'
  | 'arrived'
  | 'passenger_on_board'
  | 'drop_off'
  | 'done';

export const STATUS_SEQUENCE: RideStatus[] = [
  'getting_ready',
  'on_the_way',
  'arrived',
  'passenger_on_board',
  'drop_off',
  'done'
];

export const STATUS_LABELS: Record<RideStatus, string> = {
  created: 'Created',
  getting_ready: 'Getting Ready',
  on_the_way: 'On The Way',
  arrived: 'Arrived',
  passenger_on_board: 'Passenger On Board',
  drop_off: 'Drop Off',
  done: 'Done'
};

export interface RideStatusEvent {
  id: string;
  rideId: string;
  reservationId: string;
  status: RideStatus;
  startedAt: string;
  endedAt?: string;
  durationSeconds?: number;
  comment?: string;
  driverId?: string;
  driverName?: string;
  createdAt: string;
}

export interface Driver {
  id: string;
  name: string;
  phone?: string;
  email?: string;
  vehicle?: string;
  licensePlate?: string;
  active: boolean;
  createdAt: string;
}

export interface TrackingTokens {
  driverToken: string;
  passengerToken: string;
  adminToken: string;
  createdAt: string;
  expiresAt?: string;
}

export interface EmailRecipientStatus {
  email: string;
  role: 'driver' | 'passenger' | 'customer' | 'admin' | 'affiliate';
  success: boolean;
  status?: 'sent' | 'failed' | 'skipped';
  messageId?: string;
  error?: string;
  timestamp?: string;
}

export interface EmailDispatchRecord {
  sentAt: string;
  driverName?: string;
  recipients: EmailRecipientStatus[];
}

export interface EmailNotificationSettings {
  admin: boolean;
  customer: boolean;
  driver: boolean;
  affiliate: boolean;
  updatedAt?: string;
}

export interface EmailLogEntry {
  id: string;
  rideId: string;
  reservationId: string;
  recipientType: 'admin' | 'customer' | 'driver' | 'affiliate';
  recipientEmail: string;
  status: 'sent' | 'failed' | 'skipped';
  messageId?: string;
  error?: string;
  timestamp: string;
}

export interface Ride {
  id: string;
  reservationId: string;
  passengerName: string;
  passengerEmail: string;
  additionalPassengerEmails?: string[];
  driverId?: string;
  driverName?: string;
  driverPhone?: string;
  currentStatus: RideStatus;
  createdAt: string;
  completedAt?: string;
  updatedAt: string;
  tokens: TrackingTokens;
  events: RideStatusEvent[];
  rideDate?: string;
  rideTime?: string;
  pickupLocation?: string;
  dropoffLocation?: string;
  affiliateName?: string;
  affiliateId?: string;
  affiliateEmail?: string;
  lastEmailDispatchedAt?: string;
  lastAssignedDriverIdForEmail?: string;
  emailDispatchStatus?: EmailDispatchRecord;
}

export interface Affiliate {
  id: string;
  name: string;
  phone?: string;
  email?: string;
  company?: string;
  notes?: string;
  active: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface TokenMapping {
  token: string;
  rideId: string;
  type: 'driver' | 'passenger' | 'admin';
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
}

export interface CompanyBranding {
  companyName: string;
  tagline?: string;
  logoUrl?: string | null;
  timeZone?: string;
  updatedAt?: string;
}

class RideDatabase {
  private rides: Map<string, Ride> = new Map();
  private events: Map<string, RideStatusEvent> = new Map();
  private tokens: Map<string, TokenMapping> = new Map();
  private drivers: Map<string, Driver> = new Map();
  private affiliates: Map<string, Affiliate> = new Map();
  private sessions: Set<string> = new Set();
  private adminEmails: string[] = [process.env.ADMIN_EMAIL || 'tachyonlimo@gmail.com'];
  private branding: CompanyBranding = {
    companyName: '95 Star Tracking',
    tagline: 'Airport Sedan Service',
    logoUrl: null,
    timeZone: process.env.APP_TIMEZONE || 'America/New_York',
    updatedAt: new Date().toISOString()
  };
  private emailNotificationSettings: EmailNotificationSettings = {
    admin: true,
    customer: true,
    driver: true,
    affiliate: true,
    updatedAt: new Date().toISOString()
  };
  private emailLogs: EmailLogEntry[] = [];
  
  private dataDir = path.join(process.cwd(), 'data');
  private dbFilePath = path.join(process.cwd(), 'data', 'rides_db.json');
  private dbBackupFilePath = path.join(process.cwd(), 'data', 'rides_db.backup.json');
  private isSyncing = false;
  private lastFirestoreSync: string | null = null;
  private lastSupabaseSync: string | null = null;
  private supabaseEventTable: 'ride_status_events' | 'ride_events' | null = null;
  private supabaseEventExtendedCols = true;
  private supabaseAffiliateStorage: 'table' | 'settings' | 'missing' | null = null;
  private supabaseAffiliateHasUpdatedAt = true;
  private affiliateWriteQueue: Promise<any> = Promise.resolve();

  constructor() {
    this.ensureDataDirectory();
    this.loadFromDisk();
  }

  private ensureDataDirectory() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
    } catch (err) {
      console.error('[Database] Failed to ensure data directory exists:', err);
    }
  }

  /**
   * Initializes real-time synchronization with Google Cloud Firestore
   * Ensures that branding, drivers, rides, and tracking tokens are permanently retained.
   */
  public async initCloudFirestoreSync(): Promise<{ success: boolean; ridesCount: number; driversCount: number; error?: string }> {
    if (this.isSyncing) {
      return { success: true, ridesCount: this.rides.size, driversCount: this.drivers.size };
    }

    this.isSyncing = true;

    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) {
        if (process.env.DISABLE_FIRESTORE === 'true' || process.env.NO_FIREBASE === 'true') {
          console.log('[Database] Firestore disabled via environment. Running standalone disk storage.');
        } else {
          console.warn('[Database] Firestore configuration not found or disabled. Using disk storage.');
        }
        this.isSyncing = false;
        return { success: true, ridesCount: this.rides.size, driversCount: this.drivers.size };
      }

      console.log('[Database] Connecting Firestore database sync...');

      // 1. Fetch Company Branding from Cloud Firestore
      try {
        const brandRef = doc(fsDb, 'settings', 'branding');
        const brandDoc = await getDoc(brandRef);
        if (brandDoc.exists()) {
          const brandData = brandDoc.data() as CompanyBranding;
          if (brandData && brandData.companyName) {
            this.branding = {
              companyName: brandData.companyName || this.branding.companyName,
              tagline: brandData.tagline || this.branding.tagline,
              logoUrl: brandData.logoUrl || this.branding.logoUrl,
              timeZone: brandData.timeZone || this.branding.timeZone || 'America/New_York',
              updatedAt: brandData.updatedAt || new Date().toISOString()
            };
            console.log(`[Database] Synced company branding from Firestore (Company: ${this.branding.companyName}, Logo: ${Boolean(this.branding.logoUrl)})`);
          }
        } else {
          // Push current baseline branding to Firestore
          await setDoc(brandRef, sanitizeForFirestore(this.branding), { merge: true });
        }
      } catch (err) {
        console.warn('[Database] Firestore branding sync error:', err);
      }

      // 2. Fetch Admin Emails from Cloud Firestore
      try {
        const emailRef = doc(fsDb, 'settings', 'admin_emails');
        const emailDoc = await getDoc(emailRef);
        if (emailDoc.exists()) {
          const data = emailDoc.data();
          if (Array.isArray(data?.emails) && data.emails.length > 0) {
            this.adminEmails = data.emails;
            console.log(`[Database] Synced ${this.adminEmails.length} admin notification emails from Firestore.`);
          }
        } else if (this.adminEmails.length > 0) {
          await setDoc(emailRef, sanitizeForFirestore({ emails: this.adminEmails, updatedAt: new Date().toISOString() }));
        }
      } catch (err) {
        console.warn('[Database] Firestore admin emails sync error:', err);
      }

      // 2.5. Fetch Email Notification Settings from Cloud Firestore
      try {
        const notifRef = doc(fsDb, 'settings', 'email_notifications');
        const notifDoc = await getDoc(notifRef);
        if (notifDoc.exists()) {
          const data = notifDoc.data() as EmailNotificationSettings;
          if (data) {
            this.emailNotificationSettings = {
              admin: data.admin !== undefined ? Boolean(data.admin) : true,
              customer: data.customer !== undefined ? Boolean(data.customer) : true,
              driver: data.driver !== undefined ? Boolean(data.driver) : true,
              affiliate: data.affiliate !== undefined ? Boolean(data.affiliate) : true,
              updatedAt: data.updatedAt || new Date().toISOString()
            };
            console.log('[Database] Synced Email Notification Settings from Firestore:', this.emailNotificationSettings);
          }
        } else {
          await setDoc(notifRef, sanitizeForFirestore(this.emailNotificationSettings));
        }
      } catch (err) {
        console.warn('[Database] Firestore email notification settings sync note:', err);
      }

      // 3. Fetch Drivers from Cloud Firestore
      try {
        const driversRef = collection(fsDb, 'drivers');
        const driversSnap = await getDocs(driversRef);
        if (!driversSnap.empty) {
          for (const docSnap of driversSnap.docs) {
            const d = docSnap.data() as Driver;
            if (d && d.id && d.name) {
              this.drivers.set(d.id, d);
            }
          }
          console.log(`[Database] Synced ${driversSnap.size} fleet drivers from Firestore.`);
        } else {
          // If Firestore is empty, upload initial fleet drivers
          if (this.drivers.size === 0) {
            this.seedDefaultDrivers();
          }
          for (const d of this.drivers.values()) {
            const driverDocRef = doc(fsDb, 'drivers', d.id);
            await setDoc(driverDocRef, sanitizeForFirestore(d), { merge: true });
          }
          console.log(`[Database] Uploaded ${this.drivers.size} baseline drivers to Firestore.`);
        }
      } catch (err) {
        console.warn('[Database] Firestore drivers sync error:', err);
      }

      // 3.5. Fetch Affiliates from Cloud Firestore
      try {
        const affiliatesRef = collection(fsDb, 'affiliates');
        const affiliatesSnap = await getDocs(affiliatesRef);
        if (!affiliatesSnap.empty) {
          for (const docSnap of affiliatesSnap.docs) {
            const a = this.rowToAffiliate({ id: docSnap.id, ...docSnap.data() });
            if (a) {
              this.mergeAffiliateIntoMap(a);
            }
          }
          console.log(`[Database] Synced ${affiliatesSnap.size} affiliates from Firestore.`);
        } else if (this.affiliates.size > 0) {
          for (const a of this.affiliates.values()) {
            await this.writeAffiliateToFirestore(a);
          }
          console.log(`[Database] Uploaded ${this.affiliates.size} existing affiliates to Firestore.`);
        }
      } catch (err) {
        console.warn('[Database] Firestore affiliates sync error:', err);
      }

      // 4. Fetch Rides from Cloud Firestore
      try {
        const ridesRef = collection(fsDb, 'rides');
        const ridesSnap = await getDocs(ridesRef);
        if (!ridesSnap.empty) {
          for (const docSnap of ridesSnap.docs) {
            const r = docSnap.data() as Ride;
            if (r && r.id && r.reservationId) {
              // Register tracking tokens
              if (r.tokens) {
                if (r.tokens.driverToken) {
                  this.tokens.set(r.tokens.driverToken, { token: r.tokens.driverToken, rideId: r.id, type: 'driver', createdAt: r.createdAt });
                }
                if (r.tokens.passengerToken) {
                  this.tokens.set(r.tokens.passengerToken, { token: r.tokens.passengerToken, rideId: r.id, type: 'passenger', createdAt: r.createdAt });
                }
                if (r.tokens.adminToken) {
                  this.tokens.set(r.tokens.adminToken, { token: r.tokens.adminToken, rideId: r.id, type: 'admin', createdAt: r.createdAt });
                }
              }
              // Register events
              const existingRide = this.rides.get(r.id);
              const mergedEvents = this.mergeEventLists(existingRide?.events, r.events);
              for (const evt of mergedEvents) {
                if (evt && evt.id) {
                  this.events.set(evt.id, evt);
                }
              }

              if (existingRide) {
                const existingRank = this.statusProgressRank(existingRide.currentStatus);
                const fsRank = this.statusProgressRank(r.currentStatus);
                const existingTime = new Date(existingRide.updatedAt || existingRide.createdAt).getTime() || 0;
                const fsTime = new Date(r.updatedAt || r.createdAt).getTime() || 0;
                const useFsScalars = fsRank > existingRank || (fsRank === existingRank && fsTime > existingTime);

                const consolidated: Ride = {
                  ...(useFsScalars ? existingRide : r),
                  ...(useFsScalars ? r : existingRide),
                  currentStatus: fsRank > existingRank ? r.currentStatus : existingRide.currentStatus,
                  completedAt: existingRide.completedAt || r.completedAt,
                  updatedAt: fsTime > existingTime ? r.updatedAt : existingRide.updatedAt,
                  events: mergedEvents
                };
                this.ensureRideEvents(consolidated);
                this.rides.set(r.id, consolidated);
              } else {
                r.events = mergedEvents;
                this.ensureRideEvents(r);
                this.rides.set(r.id, r);
              }
            }
          }
          console.log(`[Database] Synced ${ridesSnap.size} permanent rides from Firestore.`);
        } else if (this.rides.size > 0) {
          // Upload local rides to Firestore
          for (const r of this.rides.values()) {
            await this.syncRideToFirestore(r);
          }
          console.log(`[Database] Uploaded ${this.rides.size} local rides to Firestore.`);
        }
      } catch (err) {
        console.warn('[Database] Firestore rides sync error:', err);
      }

      this.lastFirestoreSync = new Date().toISOString();
      this.persistToDisk();
      this.isSyncing = false;

      return {
        success: true,
        ridesCount: this.rides.size,
        driversCount: this.drivers.size
      };
    } catch (globalErr: any) {
      this.isSyncing = false;
      console.warn('[Database] Firestore sync initialization error (continuing with local mirror):', globalErr);
      return {
        success: false,
        ridesCount: this.rides.size,
        driversCount: this.drivers.size,
        error: globalErr.message || 'Unknown Firestore sync error'
      };
    }
  }

  /**
   * Helper to write a ride to Firestore with sanitization and error catching
   */
  public async syncRideToFirestore(ride: Ride): Promise<boolean> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return false;
      const rideRef = doc(fsDb, 'rides', ride.id);
      const sanitized = sanitizeForFirestore(ride);
      await setDoc(rideRef, sanitized, { merge: true });
      return true;
    } catch (err) {
      console.error(`[Database] Error saving ride ${ride.id} to Firestore:`, err);
      return false;
    }
  }

  /**
   * Helper to delete a ride from Firestore
   */
  public async deleteRideFromFirestore(rideId: string): Promise<boolean> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return false;
      const rideRef = doc(fsDb, 'rides', rideId);
      await deleteDoc(rideRef);
      return true;
    } catch (err) {
      console.error(`[Database] Error deleting ride ${rideId} from Firestore:`, err);
      return false;
    }
  }

  /**
   * Helper to sync a driver to Firestore
   */
  public async syncDriverToFirestore(driver: Driver): Promise<boolean> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return false;
      const driverRef = doc(fsDb, 'drivers', driver.id);
      const sanitized = sanitizeForFirestore(driver);
      await setDoc(driverRef, sanitized, { merge: true });
      return true;
    } catch (err) {
      console.error(`[Database] Error saving driver ${driver.id} to Firestore:`, err);
      return false;
    }
  }

  /**
   * Helper to delete a driver from Firestore
   */
  public async deleteDriverFromFirestore(driverId: string): Promise<boolean> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return false;
      const driverRef = doc(fsDb, 'drivers', driverId);
      await deleteDoc(driverRef);
      return true;
    } catch (err) {
      console.error(`[Database] Error deleting driver ${driverId} from Firestore:`, err);
      return false;
    }
  }

  /**
   * Helper to sync an affiliate to Firestore with detailed result
   */
  private async writeAffiliateToFirestore(affiliate: Affiliate): Promise<{ success: boolean; error?: string }> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return { success: false, error: 'Firestore not initialized' };
      const affRef = doc(fsDb, 'affiliates', affiliate.id);
      const sanitized = sanitizeForFirestore(affiliate);
      await setDoc(affRef, sanitized, { merge: true });
      return { success: true };
    } catch (err: any) {
      const msg = err?.message || String(err);
      console.error(`[Database] Error saving affiliate ${affiliate.id} to Firestore:`, msg);
      return { success: false, error: msg };
    }
  }

  public async syncAffiliateToFirestore(affiliate: Affiliate): Promise<boolean> {
    const res = await this.writeAffiliateToFirestore(affiliate);
    return res.success;
  }

  /**
   * Helper to delete an affiliate from Firestore with detailed result
   */
  private async removeAffiliateFromFirestore(affiliateId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return { success: false, error: 'Firestore not initialized' };
      const affRef = doc(fsDb, 'affiliates', affiliateId);
      await deleteDoc(affRef);
      return { success: true };
    } catch (err: any) {
      const msg = err?.message || String(err);
      console.error(`[Database] Error deleting affiliate ${affiliateId} from Firestore:`, msg);
      return { success: false, error: msg };
    }
  }

  public async deleteAffiliateFromFirestore(affiliateId: string): Promise<boolean> {
    const res = await this.removeAffiliateFromFirestore(affiliateId);
    return res.success;
  }

  /**
   * Helper to write a ride to Supabase with error catching
   */
  public async syncRideToSupabase(ride: Ride): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return false;

      // If ride has an assigned driver, make sure that driver exists and is synced to Supabase first
      if (ride.driverId) {
        let driver = this.drivers.get(ride.driverId);
        if (!driver) {
          driver = {
            id: ride.driverId,
            name: ride.driverName || 'Driver',
            phone: ride.driverPhone || undefined,
            active: true,
            createdAt: ride.createdAt || new Date().toISOString()
          };
          this.drivers.set(driver.id, driver);
        }
        await this.syncDriverToSupabase(driver);
      }

      const row: Record<string, any> = {
        id: ride.id,
        reservation_id: ride.reservationId,
        passenger_name: ride.passengerName,
        passenger_email: ride.passengerEmail,
        additional_passenger_emails: ride.additionalPassengerEmails || [],
        driver_id: ride.driverId || null,
        driver_name: ride.driverName || null,
        driver_phone: ride.driverPhone || null,
        current_status: ride.currentStatus,
        created_at: ride.createdAt,
        completed_at: ride.completedAt || null,
        updated_at: ride.updatedAt || new Date().toISOString(),
        tokens: ride.tokens || {},
        last_email_dispatched_at: ride.lastEmailDispatchedAt || null,
        last_assigned_driver_id_for_email: ride.lastAssignedDriverIdForEmail || null,
        email_dispatch_status: ride.emailDispatchStatus || null
      };

      let { error } = await supabase.from('rides').upsert(row, { onConflict: 'id' });

      // If error is foreign key violation on driver_id:
      if (error && (
        error.code === '23503' ||
        error.message.includes('rides_driver_id_fkey') || 
        error.message.includes('violates foreign key constraint') ||
        error.message.includes('foreign key')
      )) {
        console.warn(`[Ride-Diagnostics][Database] Supabase driver foreign key violation for driver ${ride.driverId}. Retrying with driver_id null while keeping driver_name.`);
        row.driver_id = null;
        const retryResult = await supabase.from('rides').upsert(row, { onConflict: 'id' });
        if (retryResult.error) {
          console.error(`[Database] Error saving ride ${ride.id} to Supabase driver-fallback:`, retryResult.error.message);
          return false;
        }
      } else if (error) {
        console.error(`[Database] Error saving ride ${ride.id} to Supabase:`, error.message);
        return false;
      }

      // Also persist all status events for this ride into Supabase event audit table
      if (Array.isArray(ride.events) && ride.events.length > 0) {
        await this.upsertEventsToSupabase(ride.events, ride);
      }

      return true;
    } catch (err) {
      console.error(`[Database] Exception saving ride ${ride.id} to Supabase:`, err);
      return false;
    }
  }

  /**
   * Upserts one or more RideStatusEvent rows to Supabase (supporting both ride_status_events
   * and ride_events tables, as well as core 8-column schema without optional comment/driver columns).
   */
  private async upsertEventsToSupabase(events: RideStatusEvent[], parentRide?: Ride): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase || !Array.isArray(events) || events.length === 0) return false;

      const buildRows = (includeExtended: boolean) =>
        events.map(e => {
          const base: Record<string, any> = {
            id: e.id,
            ride_id: e.rideId || parentRide?.id,
            reservation_id: e.reservationId || parentRide?.reservationId,
            status: e.status,
            started_at: e.startedAt,
            ended_at: e.endedAt || null,
            duration_seconds: e.durationSeconds !== undefined ? e.durationSeconds : null,
            created_at: e.createdAt || e.startedAt || new Date().toISOString()
          };
          if (includeExtended) {
            base.comment = e.comment || null;
            base.driver_id = e.driverId || null;
            base.driver_name = e.driverName || null;
          }
          return base;
        });

      const isMissingTableErr = (msg?: string) =>
        Boolean(msg && (msg.includes('relation') || msg.includes('does not exist') || msg.includes('Could not find the table')));

      const isMissingColumnErr = (msg?: string) =>
        Boolean(msg && (msg.includes('schema cache') || msg.includes('column') || msg.includes('comment') || msg.includes('driver_id') || msg.includes('driver_name')));

      const tryTable = async (tableName: 'ride_status_events' | 'ride_events') => {
        let res = await supabase.from(tableName).upsert(buildRows(this.supabaseEventExtendedCols), { onConflict: 'id' });
        if (res.error && this.supabaseEventExtendedCols && !isMissingTableErr(res.error.message) && isMissingColumnErr(res.error.message)) {
          this.supabaseEventExtendedCols = false;
          res = await supabase.from(tableName).upsert(buildRows(false), { onConflict: 'id' });
        }
        return res;
      };

      const tablesToTry: ('ride_status_events' | 'ride_events')[] = this.supabaseEventTable
        ? [this.supabaseEventTable]
        : ['ride_status_events', 'ride_events'];

      let lastErr: any = null;
      for (const table of tablesToTry) {
        const res = await tryTable(table);
        if (!res.error) {
          this.supabaseEventTable = table;
          return true;
        }
        lastErr = res.error;
        if (!isMissingTableErr(res.error.message)) {
          break;
        }
      }

      if (lastErr) {
        console.error(`[Database] Error upserting ${events.length} event(s) to Supabase:`, lastErr.message);
      }
      return false;
    } catch (err) {
      console.error('[Database] Exception upserting events to Supabase:', err);
      return false;
    }
  }

  /**
   * Helper to sync a single event to Supabase ride_status_events / ride_events table
   */
  public async syncEventToSupabase(event: RideStatusEvent): Promise<boolean> {
    return this.upsertEventsToSupabase([event]);
  }

  /**
   * Helper to delete a ride from Supabase
   */
  public async deleteRideFromSupabase(rideId: string): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return false;
      const { error } = await supabase.from('rides').delete().eq('id', rideId);
      if (error) {
        console.error(`[Database] Error deleting ride ${rideId} from Supabase:`, error.message);
        return false;
      }
      return true;
    } catch (err) {
      console.error(`[Database] Exception deleting ride ${rideId} from Supabase:`, err);
      return false;
    }
  }

  /**
   * Helper to sync a driver to Supabase
   */
  public async syncDriverToSupabase(driver: Driver): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return false;

      const row = {
        id: driver.id,
        name: driver.name,
        phone: driver.phone || null,
        email: driver.email || null,
        vehicle: driver.vehicle || null,
        license_plate: driver.licensePlate || null,
        active: driver.active,
        created_at: driver.createdAt
      };

      // Try 'drivers' first (primary table in Supabase)
      let { error } = await supabase.from('drivers').upsert(row, { onConflict: 'id' });
      if (error && error.message.includes('Could not find the table')) {
        const fallback = await supabase.from('fleet_drivers').upsert(row, { onConflict: 'id' });
        error = fallback.error;
      }

      if (error) {
        console.error(`[Database] Error saving driver ${driver.id} to Supabase:`, error.message);
        return false;
      }
      return true;
    } catch (err) {
      console.error(`[Database] Exception saving driver ${driver.id} to Supabase:`, err);
      return false;
    }
  }

  /**
   * Helper to delete a driver from Supabase
   */
  public async deleteDriverFromSupabase(driverId: string): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return false;

      let { error } = await supabase.from('drivers').delete().eq('id', driverId);
      if (error && error.message.includes('Could not find the table')) {
        const fallback = await supabase.from('fleet_drivers').delete().eq('id', driverId);
        error = fallback.error;
      }

      if (error) {
        console.error(`[Database] Error deleting driver ${driverId} from Supabase:`, error.message);
        return false;
      }
      return true;
    } catch (err) {
      console.error(`[Database] Exception deleting driver ${driverId} from Supabase:`, err);
      return false;
    }
  }

  private isMissingSupabaseTableError(error: any): boolean {
    if (!error) return false;
    const code = String(error.code || '');
    const msg = String(error.message || '').toLowerCase();
    return (
      code === '42P01' ||
      code === 'PGRST205' ||
      msg.includes('could not find the table') ||
      (msg.includes('relation') && msg.includes('does not exist'))
    );
  }

  private isMissingSupabaseColumnError(error: any, columnName: string): boolean {
    if (!error) return false;
    const code = String(error.code || '');
    const msg = String(error.message || '').toLowerCase();
    return (
      (code === '42703' || code === 'PGRST204' || msg.includes('schema cache') || msg.includes('column')) &&
      msg.includes(columnName.toLowerCase())
    );
  }

  private rowToAffiliate(row: any): Affiliate | null {
    if (!row || !row.id || !row.name) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      phone: row.phone ? String(row.phone) : undefined,
      email: row.email ? String(row.email) : undefined,
      company: row.company ? String(row.company) : undefined,
      notes: row.notes ? String(row.notes) : undefined,
      active: row.active !== undefined ? Boolean(row.active) : true,
      createdAt: row.created_at || row.createdAt || new Date().toISOString(),
      updatedAt: row.updated_at || row.updatedAt || undefined
    };
  }

  private affiliateTimestamp(a: Affiliate): number {
    return new Date(a.updatedAt || a.createdAt || 0).getTime() || 0;
  }

  private mergeAffiliateIntoMap(affiliate: Affiliate, targetMap: Map<string, Affiliate> = this.affiliates): boolean {
    const existing = targetMap.get(affiliate.id);
    if (!existing) {
      targetMap.set(affiliate.id, affiliate);
      return true;
    }
    const existingTime = this.affiliateTimestamp(existing);
    const incomingTime = this.affiliateTimestamp(affiliate);
    if (incomingTime > existingTime) {
      targetMap.set(affiliate.id, { ...existing, ...affiliate });
      return true;
    }
    if (incomingTime === existingTime) {
      const merged: Affiliate = { ...existing, ...affiliate };
      if (JSON.stringify(merged) !== JSON.stringify(existing)) {
        targetMap.set(affiliate.id, merged);
        return true;
      }
    }
    return false;
  }

  private runAffiliateWriteSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.affiliateWriteQueue.then(fn, fn);
    this.affiliateWriteQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async readAffiliatesFromSupabaseSettings(
    supabase: any
  ): Promise<{ affiliates: Affiliate[]; error?: string; tableMissing?: boolean }> {
    try {
      const { data, error } = await supabase
        .from('system_settings')
        .select('value')
        .eq('key', 'affiliates')
        .maybeSingle();

      if (error) {
        return {
          affiliates: [],
          error: error.message,
          tableMissing: this.isMissingSupabaseTableError(error)
        };
      }

      const rawList = data?.value?.affiliates;
      if (!Array.isArray(rawList)) {
        return { affiliates: [] };
      }

      const parsed: Affiliate[] = [];
      for (const item of rawList) {
        const aff = this.rowToAffiliate(item);
        if (aff) parsed.push(aff);
      }
      return { affiliates: parsed };
    } catch (err: any) {
      return { affiliates: [], error: err?.message || String(err) };
    }
  }

  private async writeAffiliatesListToSupabaseSettings(
    supabase: any,
    options: { upsertAffiliate?: Affiliate; deleteId?: string; includeInMemory?: boolean }
  ): Promise<{ success: boolean; error?: string; tableMissing?: boolean }> {
    const readRes = await this.readAffiliatesFromSupabaseSettings(supabase);
    if (readRes.error) {
      if (readRes.tableMissing) {
        return { success: false, error: readRes.error, tableMissing: true };
      }
      console.error('[Database] Failed reading existing affiliates from Supabase system_settings before write:', readRes.error);
      return { success: false, error: readRes.error };
    }

    const mergedMap = new Map<string, Affiliate>();
    for (const existingAff of readRes.affiliates) {
      if (options.deleteId && existingAff.id === options.deleteId) continue;
      this.mergeAffiliateIntoMap(existingAff, mergedMap);
    }

    if (options.includeInMemory) {
      for (const memAff of this.affiliates.values()) {
        if (options.deleteId && memAff.id === options.deleteId) continue;
        this.mergeAffiliateIntoMap(memAff, mergedMap);
      }
    }

    if (options.upsertAffiliate) {
      mergedMap.set(options.upsertAffiliate.id, options.upsertAffiliate);
    }

    if (options.deleteId) {
      mergedMap.delete(options.deleteId);
    }

    const mergedList = Array.from(mergedMap.values()).sort((a, b) => a.name.localeCompare(b.name));

    const { error: upsertErr } = await supabase.from('system_settings').upsert(
      {
        key: 'affiliates',
        value: { affiliates: mergedList },
        updated_at: new Date().toISOString()
      },
      { onConflict: 'key' }
    );

    if (upsertErr) {
      console.error('[Database] Error saving affiliates to Supabase system_settings:', upsertErr.message);
      return { success: false, error: upsertErr.message };
    }

    // Preserve any previously saved affiliates discovered in Supabase inside local memory
    for (const aff of mergedList) {
      if (options.deleteId && aff.id === options.deleteId) continue;
      this.mergeAffiliateIntoMap(aff, this.affiliates);
    }

    return { success: true };
  }

  /**
   * Helper to write an affiliate to Supabase (uses affiliates table if present,
   * otherwise performs a safe, serialized read-merge-write in system_settings).
   */
  private async writeAffiliateToSupabase(
    affiliate: Affiliate
  ): Promise<{ success: boolean; error?: string; tableMissing?: boolean }> {
    return this.runAffiliateWriteSerialized(async () => {
      try {
        const supabase = getSupabaseClient();
        if (!supabase) return { success: false, error: 'Supabase client not configured' };

        if (this.supabaseAffiliateStorage !== 'settings') {
          const buildRow = (withUpdatedAt: boolean) => {
            const row: Record<string, any> = {
              id: affiliate.id,
              name: affiliate.name,
              phone: affiliate.phone || null,
              email: affiliate.email || null,
              company: affiliate.company || null,
              notes: affiliate.notes || null,
              active: affiliate.active,
              created_at: affiliate.createdAt
            };
            if (withUpdatedAt && affiliate.updatedAt) {
              row.updated_at = affiliate.updatedAt;
            }
            return row;
          };

          let { error } = await supabase
            .from('affiliates')
            .upsert(buildRow(this.supabaseAffiliateHasUpdatedAt), { onConflict: 'id' });

          if (error && this.supabaseAffiliateHasUpdatedAt && !this.isMissingSupabaseTableError(error) && this.isMissingSupabaseColumnError(error, 'updated_at')) {
            this.supabaseAffiliateHasUpdatedAt = false;
            const retry = await supabase.from('affiliates').upsert(buildRow(false), { onConflict: 'id' });
            error = retry.error;
          }

          if (!error) {
            this.supabaseAffiliateStorage = 'table';
            return { success: true };
          }

          if (this.isMissingSupabaseTableError(error)) {
            this.supabaseAffiliateStorage = 'settings';
          } else {
            console.error(`[Database] Error saving affiliate ${affiliate.id} to Supabase:`, error.message);
            return { success: false, error: error.message };
          }
        }

        // Safe serialized read-merge-write fallback to system_settings
        const fallbackRes = await this.writeAffiliatesListToSupabaseSettings(supabase, {
          upsertAffiliate: affiliate,
          includeInMemory: true
        });
        if (fallbackRes.tableMissing) {
          this.supabaseAffiliateStorage = 'missing';
          return {
            success: false,
            tableMissing: true,
            error: "Supabase is missing the 'affiliates' table (and 'system_settings' fallback table). Run the CREATE TABLE IF NOT EXISTS affiliates SQL from server/schema.sql in your Supabase SQL Editor."
          };
        }
        return fallbackRes;
      } catch (err: any) {
        const msg = err?.message || String(err);
        console.error(`[Database] Exception saving affiliate ${affiliate.id} to Supabase:`, msg);
        return { success: false, error: msg };
      }
    });
  }

  public async syncAffiliateToSupabase(affiliate: Affiliate): Promise<boolean> {
    const res = await this.writeAffiliateToSupabase(affiliate);
    return res.success;
  }

  /**
   * Helper to delete an affiliate from Supabase with detailed result
   */
  private async removeAffiliateFromSupabase(
    affiliateId: string
  ): Promise<{ success: boolean; error?: string; tableMissing?: boolean }> {
    return this.runAffiliateWriteSerialized(async () => {
      try {
        const supabase = getSupabaseClient();
        if (!supabase) return { success: false, error: 'Supabase client not configured' };

        if (this.supabaseAffiliateStorage !== 'settings') {
          const { error } = await supabase.from('affiliates').delete().eq('id', affiliateId);

          if (!error) {
            this.supabaseAffiliateStorage = 'table';
            // Also clean up if legacy fallback entry exists in system_settings
            const settingsRes = await this.readAffiliatesFromSupabaseSettings(supabase);
            if (!settingsRes.error && settingsRes.affiliates.some(a => a.id === affiliateId)) {
              await this.writeAffiliatesListToSupabaseSettings(supabase, { deleteId: affiliateId });
            }
            return { success: true };
          }

          if (this.isMissingSupabaseTableError(error)) {
            this.supabaseAffiliateStorage = 'settings';
          } else {
            console.error(`[Database] Error deleting affiliate ${affiliateId} from Supabase:`, error.message);
            return { success: false, error: error.message };
          }
        }

        const fallbackRes = await this.writeAffiliatesListToSupabaseSettings(supabase, { deleteId: affiliateId });
        if (fallbackRes.tableMissing) {
          this.supabaseAffiliateStorage = 'missing';
          return {
            success: false,
            tableMissing: true,
            error: "Supabase is missing the 'affiliates' table (and 'system_settings' fallback table)."
          };
        }
        return fallbackRes;
      } catch (err: any) {
        const msg = err?.message || String(err);
        console.error(`[Database] Exception deleting affiliate ${affiliateId} from Supabase:`, msg);
        return { success: false, error: msg };
      }
    });
  }

  public async deleteAffiliateFromSupabase(affiliateId: string): Promise<boolean> {
    const res = await this.removeAffiliateFromSupabase(affiliateId);
    return res.success;
  }

  /**
   * Helper to sync branding to Firestore
   */
  public async syncBrandingToFirestore(branding: CompanyBranding): Promise<boolean> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return false;
      const brandRef = doc(fsDb, 'settings', 'branding');
      const sanitized = sanitizeForFirestore(branding);
      await setDoc(brandRef, sanitized, { merge: true });
      return true;
    } catch (err) {
      console.error('[Database] Error saving branding to Firestore:', err);
      return false;
    }
  }

  /**
   * Helper to sync admin emails to Firestore
   */
  public async syncAdminEmailsToFirestore(emails: string[]): Promise<boolean> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return false;
      const emailRef = doc(fsDb, 'settings', 'admin_emails');
      await setDoc(emailRef, sanitizeForFirestore({ emails, updatedAt: new Date().toISOString() }));
      return true;
    } catch (err) {
      console.error('[Database] Error saving admin emails to Firestore:', err);
      return false;
    }
  }

  /**
   * Helper to sync branding to Supabase
   */
  public async syncBrandingToSupabase(branding: CompanyBranding): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return false;

      // Try company_branding table first
      let { error } = await supabase
        .from('company_branding')
        .upsert({
          id: 'default_branding',
          company_name: branding.companyName,
          tagline: branding.tagline || null,
          logo_url: branding.logoUrl || null,
          updated_at: branding.updatedAt || new Date().toISOString()
        }, { onConflict: 'id' });

      if (error && error.message.includes('Could not find the table')) {
        const fallback = await supabase
          .from('system_settings')
          .upsert({
            key: 'branding',
            value: branding,
            updated_at: new Date().toISOString()
          }, { onConflict: 'key' });
        error = fallback.error;
      }

      if (error) {
        console.error('[Database] Error saving branding to Supabase:', error.message);
        return false;
      }
      return true;
    } catch (err) {
      console.error('[Database] Exception saving branding to Supabase:', err);
      return false;
    }
  }

  /**
   * Helper to sync admin emails to Supabase
   */
  public async syncAdminEmailsToSupabase(emails: string[]): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return false;

      // If admin_emails table exists, sync the primary email
      if (emails.length > 0) {
        await supabase
          .from('admin_emails')
          .upsert({
            email: emails[0],
            is_primary: true
          }, { onConflict: 'email' });
      }

      // Also try system_settings for array storage
      await supabase
        .from('system_settings')
        .upsert({
          key: 'admin_emails',
          value: { emails },
          updated_at: new Date().toISOString()
        }, { onConflict: 'key' });

      return true;
    } catch (err) {
      console.error('[Database] Exception saving admin emails to Supabase:', err);
      return false;
    }
  }

  /**
   * Helper to sync email notification settings to Firestore
   */
  public async syncEmailSettingsToFirestore(settings: EmailNotificationSettings): Promise<boolean> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return false;
      const notifRef = doc(fsDb, 'settings', 'email_notifications');
      await setDoc(notifRef, sanitizeForFirestore(settings));
      return true;
    } catch (err) {
      console.error('[Database] Error saving email notification settings to Firestore:', err);
      return false;
    }
  }

  /**
   * Helper to sync email notification settings to Supabase
   */
  public async syncEmailSettingsToSupabase(settings: EmailNotificationSettings): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return false;

      await supabase
        .from('system_settings')
        .upsert({
          key: 'email_notifications_settings',
          value: settings,
          updated_at: new Date().toISOString()
        }, { onConflict: 'key' });

      return true;
    } catch (err) {
      console.error('[Database] Exception saving email notification settings to Supabase:', err);
      return false;
    }
  }

  /**
   * Helper to sync email delivery log to Firestore
   */
  public async syncEmailLogToFirestore(log: EmailLogEntry): Promise<boolean> {
    try {
      const fsDb = getFirestoreServer();
      if (!fsDb) return false;
      const logRef = doc(fsDb, 'email_logs', log.id);
      await setDoc(logRef, sanitizeForFirestore(log));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Helper to sync email delivery log to Supabase
   */
  public async syncEmailLogToSupabase(log: EmailLogEntry): Promise<boolean> {
    try {
      const supabase = getSupabaseClient();
      if (!supabase) return false;

      const recentLogs = this.emailLogs.slice(-100);
      await supabase
        .from('system_settings')
        .upsert({
          key: 'email_logs',
          value: { logs: recentLogs },
          updated_at: new Date().toISOString()
        }, { onConflict: 'key' });

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Initializes real-time synchronization with Supabase PostgreSQL.
   * If tables are empty, seeds with existing 193 rides.
   * If tables contain records, pulls them as authoritative source of truth.
   */
  public async initSupabaseSync(): Promise<{ success: boolean; ridesCount: number; driversCount: number; error?: string }> {
    if (!isSupabaseConfigured()) {
      return { success: false, ridesCount: this.rides.size, driversCount: this.drivers.size, error: 'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY not configured' };
    }

    try {
      const supabase = getSupabaseClient();
      if (!supabase) {
        return { success: false, ridesCount: this.rides.size, driversCount: this.drivers.size, error: 'Failed to create Supabase client' };
      }

      console.log('[Database] Connecting Supabase PostgreSQL sync...');

      // 1. Fetch Branding
      try {
        const { data: brandData, error: brandErr } = await supabase
          .from('company_branding')
          .select('*')
          .limit(1)
          .single();

        if (!brandErr && brandData) {
          this.branding = {
            companyName: brandData.company_name || this.branding.companyName,
            tagline: brandData.tagline || this.branding.tagline,
            logoUrl: brandData.logo_url || this.branding.logoUrl,
            timeZone: this.branding.timeZone || 'America/New_York',
            updatedAt: brandData.updated_at || new Date().toISOString()
          };
          console.log(`[Database] Synced company branding from Supabase (${this.branding.companyName})`);
        } else {
          // Fallback to system_settings
          const { data: sysBrand } = await supabase
            .from('system_settings')
            .select('value')
            .eq('key', 'branding')
            .single();
          if (sysBrand?.value) {
            const b = sysBrand.value as CompanyBranding;
            this.branding = {
              companyName: b.companyName || this.branding.companyName,
              tagline: b.tagline || this.branding.tagline,
              logoUrl: b.logoUrl || this.branding.logoUrl,
              timeZone: b.timeZone || this.branding.timeZone || 'America/New_York',
              updatedAt: b.updatedAt || new Date().toISOString()
            };
          } else if (this.branding.companyName) {
            await this.syncBrandingToSupabase(this.branding);
          }
        }
      } catch (err) {
        console.warn('[Database] Supabase branding fetch note:', err);
      }

      // 2. Fetch Admin Emails
      try {
        const { data: emailRows, error: emailErr } = await supabase
          .from('admin_emails')
          .select('email');

        if (!emailErr && Array.isArray(emailRows) && emailRows.length > 0) {
          this.adminEmails = emailRows.map(r => r.email).filter(Boolean);
          console.log(`[Database] Synced ${this.adminEmails.length} admin notification emails from Supabase.`);
        } else {
          const { data: emailData } = await supabase
            .from('system_settings')
            .select('value')
            .eq('key', 'admin_emails')
            .single();

          if (Array.isArray(emailData?.value?.emails) && emailData.value.emails.length > 0) {
            this.adminEmails = emailData.value.emails;
          } else if (this.adminEmails.length > 0) {
            await this.syncAdminEmailsToSupabase(this.adminEmails);
          }
        }
      } catch (err) {
        console.warn('[Database] Supabase admin emails fetch note:', err);
      }

      // 2.5. Fetch Email Notification Settings
      try {
        const { data: settingsData } = await supabase
          .from('system_settings')
          .select('value')
          .eq('key', 'email_notifications_settings')
          .single();

        if (settingsData?.value) {
          const s = settingsData.value;
          this.emailNotificationSettings = {
            admin: s.admin !== undefined ? Boolean(s.admin) : true,
            customer: s.customer !== undefined ? Boolean(s.customer) : true,
            driver: s.driver !== undefined ? Boolean(s.driver) : true,
            affiliate: s.affiliate !== undefined ? Boolean(s.affiliate) : true,
            updatedAt: s.updatedAt || new Date().toISOString()
          };
          console.log('[Database] Synced Email Notification Settings from Supabase:', this.emailNotificationSettings);
        } else {
          await this.syncEmailSettingsToSupabase(this.emailNotificationSettings);
        }
      } catch (err) {
        console.warn('[Database] Supabase email settings fetch note:', err);
      }

      // 3. Fetch Fleet Drivers (try 'drivers' table first, fallback to 'fleet_drivers')
      try {
        let driversData: any[] | null = null;
        const resDrivers = await this.fetchAllSupabaseRows(supabase, 'drivers');
        if (!resDrivers.error && Array.isArray(resDrivers.data)) {
          driversData = resDrivers.data;
        } else {
          const resFleet = await this.fetchAllSupabaseRows(supabase, 'fleet_drivers');
          if (!resFleet.error && Array.isArray(resFleet.data)) {
            driversData = resFleet.data;
          }
        }

        if (Array.isArray(driversData) && driversData.length > 0) {
          for (const row of driversData) {
            const d: Driver = {
              id: row.id,
              name: row.name,
              phone: row.phone || undefined,
              email: row.email || undefined,
              vehicle: row.vehicle || undefined,
              licensePlate: row.license_plate || undefined,
              active: row.active !== undefined ? row.active : true,
              createdAt: row.created_at || new Date().toISOString()
            };
            this.drivers.set(d.id, d);
          }
          console.log(`[Database] Synced ${driversData.length} drivers from Supabase.`);
        }

        // Always ensure all local drivers are uploaded to Supabase so foreign keys never fail
        if (this.drivers.size > 0) {
          for (const d of this.drivers.values()) {
            await this.syncDriverToSupabase(d);
          }
          console.log(`[Database] Ensured ${this.drivers.size} drivers are synchronized to Supabase.`);
        }
      } catch (err) {
        console.warn('[Database] Supabase drivers fetch note:', err);
      }

      // 3.5. Fetch Affiliates (supports dedicated 'affiliates' table and safe 'system_settings' fallback)
      try {
        const resAff = await this.fetchAllSupabaseRows(supabase, 'affiliates');
        if (!resAff.error && Array.isArray(resAff.data)) {
          this.supabaseAffiliateStorage = 'table';
          const tableIds = new Set<string>();
          for (const row of resAff.data) {
            const a = this.rowToAffiliate(row);
            if (a) {
              tableIds.add(a.id);
              this.mergeAffiliateIntoMap(a);
            }
          }
          console.log(`[Database] Synced ${resAff.data.length} affiliates from Supabase table.`);

          // Merge any affiliates saved previously under system_settings fallback without losing them
          const settingsRes = await this.readAffiliatesFromSupabaseSettings(supabase);
          if (!settingsRes.error && settingsRes.affiliates.length > 0) {
            for (const a of settingsRes.affiliates) {
              this.mergeAffiliateIntoMap(a);
            }
          }

          // Push any local/fallback affiliates missing from the dedicated Supabase table
          for (const a of this.affiliates.values()) {
            if (!tableIds.has(a.id)) {
              await this.writeAffiliateToSupabase(a);
            }
          }
        } else if (this.isMissingSupabaseTableError(resAff.error)) {
          this.supabaseAffiliateStorage = 'settings';
          const settingsRes = await this.readAffiliatesFromSupabaseSettings(supabase);
          if (settingsRes.tableMissing) {
            this.supabaseAffiliateStorage = 'missing';
            console.warn('[Database] Neither "affiliates" nor "system_settings" table exists in Supabase yet. Run server/schema.sql section 7 in Supabase SQL Editor to enable PostgreSQL affiliate storage.');
          } else if (settingsRes.error) {
            console.error('[Database] Supabase system_settings affiliates fetch error:', settingsRes.error);
          } else {
            const remoteIds = new Set<string>();
            for (const a of settingsRes.affiliates) {
              remoteIds.add(a.id);
              this.mergeAffiliateIntoMap(a);
            }
            console.log(`[Database] Synced ${settingsRes.affiliates.length} affiliates from Supabase system_settings.`);

            // Push any local affiliates missing from Supabase without overwriting remote ones
            const hasUnsyncedLocal = Array.from(this.affiliates.keys()).some(id => !remoteIds.has(id));
            if (hasUnsyncedLocal) {
              await this.runAffiliateWriteSerialized(() =>
                this.writeAffiliatesListToSupabaseSettings(supabase, { includeInMemory: true })
              );
            }
          }
        } else if (resAff.error) {
          console.error('[Database] Supabase affiliates fetch error:', resAff.error.message);
        }
      } catch (err) {
        console.warn('[Database] Supabase affiliates fetch note:', err);
      }

      // 4. Fetch Rides & Associated Status Events (paginated beyond PostgREST 1000-row default limit)
      try {
        let eventsRes = await this.fetchAllSupabaseRows(supabase, 'ride_status_events', { column: 'started_at', ascending: true });
        if (eventsRes.error && (eventsRes.error.message.includes('relation') || eventsRes.error.message.includes('does not exist') || eventsRes.error.message.includes('Could not find the table'))) {
          eventsRes = await this.fetchAllSupabaseRows(supabase, 'ride_events', { column: 'started_at', ascending: true });
        }
        const ridesRes = await this.fetchAllSupabaseRows(supabase, 'rides', { column: 'created_at', ascending: false });

        const ridesData = ridesRes.data;
        const ridesErr = ridesRes.error;
        const eventsData = eventsRes.data;

        // Group status events by ride_id and reservation_id
        const eventsByRideId = new Map<string, RideStatusEvent[]>();
        if (Array.isArray(eventsData)) {
          for (const evRow of eventsData) {
            const evt: RideStatusEvent = {
              id: evRow.id,
              rideId: evRow.ride_id,
              reservationId: evRow.reservation_id,
              status: evRow.status as RideStatus,
              startedAt: evRow.started_at,
              endedAt: evRow.ended_at || undefined,
              durationSeconds: evRow.duration_seconds !== null && evRow.duration_seconds !== undefined ? Number(evRow.duration_seconds) : undefined,
              comment: evRow.comment || undefined,
              driverId: evRow.driver_id || undefined,
              driverName: evRow.driver_name || undefined,
              createdAt: evRow.created_at || evRow.started_at
            };
            this.events.set(evt.id, evt);

            if (evt.rideId) {
              const list = eventsByRideId.get(evt.rideId) || [];
              list.push(evt);
              eventsByRideId.set(evt.rideId, list);
            }
            if (evt.reservationId) {
              const listByRes = eventsByRideId.get(evt.reservationId) || [];
              if (!listByRes.some(e => e.id === evt.id)) {
                listByRes.push(evt);
                eventsByRideId.set(evt.reservationId, listByRes);
              }
            }
          }
        }

        if (!ridesErr && Array.isArray(ridesData) && ridesData.length > 0) {
          for (const row of ridesData) {
            const existingRide = this.rides.get(row.id);
            const supabaseEvents = eventsByRideId.get(row.id) || eventsByRideId.get(row.reservation_id) || [];

            const matchingInMemoryEvents: RideStatusEvent[] = [];
            for (const evt of this.events.values()) {
              if (evt && (evt.rideId === row.id || (row.reservation_id && evt.reservationId === row.reservation_id))) {
                matchingInMemoryEvents.push(evt);
              }
            }
            const finalEvents = this.mergeEventLists(
              matchingInMemoryEvents,
              existingRide?.events,
              Array.isArray(row.events) ? row.events : undefined,
              supabaseEvents
            );

            const spRank = this.statusProgressRank(row.current_status as RideStatus);
            const exRank = existingRide ? this.statusProgressRank(existingRide.currentStatus) : -1;
            const resolvedStatus = exRank > spRank ? existingRide!.currentStatus : (row.current_status as RideStatus);
            const spUpdated = new Date(row.updated_at || row.created_at).getTime() || 0;
            const exUpdated = existingRide ? (new Date(existingRide.updatedAt || existingRide.createdAt).getTime() || 0) : 0;

            const r: Ride = {
              id: row.id,
              reservationId: row.reservation_id,
              passengerName: row.passenger_name,
              passengerEmail: row.passenger_email,
              additionalPassengerEmails: row.additional_passenger_emails || existingRide?.additionalPassengerEmails || [],
              driverId: row.driver_id || existingRide?.driverId || undefined,
              driverName: row.driver_name || existingRide?.driverName || undefined,
              driverPhone: row.driver_phone || existingRide?.driverPhone || undefined,
              currentStatus: resolvedStatus,
              createdAt: row.created_at,
              completedAt: row.completed_at || existingRide?.completedAt || undefined,
              updatedAt: exUpdated > spUpdated ? existingRide!.updatedAt : (row.updated_at || row.created_at),
              tokens: row.tokens || existingRide?.tokens || {},
              events: finalEvents,
              rideDate: existingRide?.rideDate,
              rideTime: existingRide?.rideTime,
              pickupLocation: existingRide?.pickupLocation,
              dropoffLocation: existingRide?.dropoffLocation,
              affiliateName: existingRide?.affiliateName,
              affiliateId: existingRide?.affiliateId,
              affiliateEmail: existingRide?.affiliateEmail,
              lastEmailDispatchedAt: row.last_email_dispatched_at || existingRide?.lastEmailDispatchedAt || undefined,
              lastAssignedDriverIdForEmail: row.last_assigned_driver_id_for_email || existingRide?.lastAssignedDriverIdForEmail || undefined,
              emailDispatchStatus: row.email_dispatch_status || existingRide?.emailDispatchStatus || undefined
            };

            this.rides.set(r.id, r);

            // Register tracking tokens
            if (r.tokens) {
              if (r.tokens.driverToken) {
                this.tokens.set(r.tokens.driverToken, { token: r.tokens.driverToken, rideId: r.id, type: 'driver', createdAt: r.createdAt });
              }
              if (r.tokens.passengerToken) {
                this.tokens.set(r.tokens.passengerToken, { token: r.tokens.passengerToken, rideId: r.id, type: 'passenger', createdAt: r.createdAt });
              }
              if (r.tokens.adminToken) {
                this.tokens.set(r.tokens.adminToken, { token: r.tokens.adminToken, rideId: r.id, type: 'admin', createdAt: r.createdAt });
              }
            }

            // Register events in lookup map
            if (Array.isArray(r.events)) {
              for (const evt of r.events) {
                if (evt && evt.id) {
                  this.events.set(evt.id, evt);
                }
              }
            }
          }
          console.log(`[Database] Synced ${ridesData.length} permanent rides and ${eventsData?.length || 0} events from Supabase.`);
        } else if (this.rides.size > 0) {
          // If Supabase table was newly created, push existing local rides up
          for (const r of this.rides.values()) {
            await this.syncRideToSupabase(r);
          }
          console.log(`[Database] Initialized Supabase with ${this.rides.size} local rides.`);
        }
      } catch (err) {
        console.warn('[Database] Supabase rides fetch note:', err);
      }

      this.lastSupabaseSync = new Date().toISOString();
      this.persistToDisk();

      return {
        success: true,
        ridesCount: this.rides.size,
        driversCount: this.drivers.size
      };
    } catch (globalErr: any) {
      console.warn('[Database] Supabase sync initialization warning:', globalErr.message);
      return {
        success: false,
        ridesCount: this.rides.size,
        driversCount: this.drivers.size,
        error: globalErr.message
      };
    }
  }

  private persistToDisk(): boolean {
    try {
      this.ensureDataDirectory();

      const serialized = {
        version: 2,
        updatedAt: new Date().toISOString(),
        rides: Array.from(this.rides.entries()),
        events: Array.from(this.events.entries()),
        tokens: Array.from(this.tokens.entries()),
        drivers: Array.from(this.drivers.entries()),
        affiliates: Array.from(this.affiliates.entries()),
        sessions: Array.from(this.sessions),
        adminEmails: this.adminEmails,
        branding: this.branding,
        emailNotificationSettings: this.emailNotificationSettings,
        emailLogs: this.emailLogs.slice(-300)
      };

      const jsonString = JSON.stringify(serialized, null, 2);
      const tempPath = `${this.dbFilePath}.tmp.${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

      fs.writeFileSync(tempPath, jsonString, 'utf-8');
      fs.renameSync(tempPath, this.dbFilePath);

      try {
        fs.writeFileSync(this.dbBackupFilePath, jsonString, 'utf-8');
      } catch (backupErr) {
        console.warn('[Database] Warning: Failed to write secondary backup file:', backupErr);
      }

      return true;
    } catch (err) {
      console.error('[Database] Critical Error: Failed to persist database to disk:', err);
      return false;
    }
  }

  private loadFromDisk() {
    this.ensureDataDirectory();

    const tryParseFile = (filePath: string): any | null => {
      try {
        if (fs.existsSync(filePath)) {
          const raw = fs.readFileSync(filePath, 'utf-8');
          if (raw && raw.trim().length > 0) {
            return JSON.parse(raw);
          }
        }
      } catch (err) {
        console.warn(`[Database] Could not read/parse database from ${filePath}:`, err);
      }
      return null;
    };

    let parsed = tryParseFile(this.dbFilePath);
    if (!parsed) {
      parsed = tryParseFile(this.dbBackupFilePath);
    }

    if (parsed) {
      try {
        this.rides = new Map(parsed.rides || []);
        this.events = new Map(parsed.events || []);
        this.tokens = new Map(parsed.tokens || []);
        this.drivers = new Map(parsed.drivers || []);
        this.affiliates = new Map(parsed.affiliates || []);
        this.sessions = new Set(parsed.sessions || []);

        if (Array.isArray(parsed.adminEmails) && parsed.adminEmails.length > 0) {
          this.adminEmails = parsed.adminEmails;
        } else {
          this.adminEmails = [process.env.ADMIN_EMAIL || 'tachyonlimo@gmail.com'];
        }

        if (parsed.emailNotificationSettings) {
          this.emailNotificationSettings = {
            admin: parsed.emailNotificationSettings.admin !== undefined ? Boolean(parsed.emailNotificationSettings.admin) : true,
            customer: parsed.emailNotificationSettings.customer !== undefined ? Boolean(parsed.emailNotificationSettings.customer) : true,
            driver: parsed.emailNotificationSettings.driver !== undefined ? Boolean(parsed.emailNotificationSettings.driver) : true,
            affiliate: parsed.emailNotificationSettings.affiliate !== undefined ? Boolean(parsed.emailNotificationSettings.affiliate) : true,
            updatedAt: parsed.emailNotificationSettings.updatedAt || new Date().toISOString()
          };
        }

        if (Array.isArray(parsed.emailLogs)) {
          this.emailLogs = parsed.emailLogs;
        }

        if (parsed.branding) {
          this.branding = {
            companyName: parsed.branding.companyName || '95 Star Tracking',
            tagline: parsed.branding.tagline || 'Airport Sedan Service',
            logoUrl: parsed.branding.logoUrl || null,
            timeZone: parsed.branding.timeZone || process.env.APP_TIMEZONE || 'America/New_York',
            updatedAt: parsed.branding.updatedAt || new Date().toISOString()
          };
        }

        for (const [rideId, ride] of this.rides.entries()) {
          if (ride.tokens) {
            if (ride.tokens.driverToken && !this.tokens.has(ride.tokens.driverToken)) {
              this.tokens.set(ride.tokens.driverToken, {
                token: ride.tokens.driverToken,
                rideId,
                type: 'driver',
                createdAt: ride.createdAt
              });
            }
            if (ride.tokens.passengerToken && !this.tokens.has(ride.tokens.passengerToken)) {
              this.tokens.set(ride.tokens.passengerToken, {
                token: ride.tokens.passengerToken,
                rideId,
                type: 'passenger',
                createdAt: ride.createdAt
              });
            }
            if (ride.tokens.adminToken && !this.tokens.has(ride.tokens.adminToken)) {
              this.tokens.set(ride.tokens.adminToken, {
                token: ride.tokens.adminToken,
                rideId,
                type: 'admin',
                createdAt: ride.createdAt
              });
            }
          }

          // Ensure events array is properly reconstructed and populated from this.events
          this.ensureRideEvents(ride);

          // If ride is completed, ensure completedAt timestamp is populated from done event if present
          if (ride.currentStatus === 'done' && !ride.completedAt) {
            const doneEvt = ride.events.find(e => e.status === 'done');
            if (doneEvt && doneEvt.startedAt) {
              ride.completedAt = doneEvt.startedAt;
            }
          }

          // Ensure referenced driver exists in this.drivers to prevent foreign key issues
          if (ride.driverId && !this.drivers.has(ride.driverId)) {
            const reconstructedDriver: Driver = {
              id: ride.driverId,
              name: ride.driverName || 'Driver',
              phone: ride.driverPhone || undefined,
              active: true,
              createdAt: ride.createdAt || new Date().toISOString()
            };
            this.drivers.set(ride.driverId, reconstructedDriver);
            console.log(`[Database] Auto-reconstructed driver reference ${ride.driverId} (${reconstructedDriver.name}) from ride #${ride.reservationId}`);
          }
        }

        if (this.drivers.size === 0) {
          this.seedDefaultDrivers();
        }

        console.log(`[Database] Loaded ${this.rides.size} permanent rides and ${this.drivers.size} drivers from local mirror.`);
        return;
      } catch (err) {
        console.error('[Database] Error reconstructing database objects from parsed data:', err);
      }
    }

    console.log('[Database] Initializing fresh database baseline.');
    this.rides = new Map();
    this.events = new Map();
    this.tokens = new Map();
    this.drivers = new Map();
    this.seedDefaultDrivers();
    this.affiliates = new Map();
    this.sessions = new Set();
    this.adminEmails = [process.env.ADMIN_EMAIL || 'tachyonlimo@gmail.com'];
    this.branding = {
      companyName: '95 Star Tracking',
      tagline: 'Airport Sedan Service',
      logoUrl: null,
      updatedAt: new Date().toISOString()
    };
    this.persistToDisk();
  }

  private seedDefaultDrivers() {
    const defaultDrivers: Driver[] = [
      {
        id: 'drv_1788179765341_38bc53',
        name: 'Hassan Mehdi Khan',
        phone: '+923121478698',
        email: 'belikemehdi786@gmail.com',
        vehicle: 'Mercedes S580',
        licensePlate: '6766744',
        active: true,
        createdAt: new Date().toISOString()
      },
      {
        id: 'drv_1788179765342_49cd64',
        name: 'Marcus Vance',
        phone: '+1 (555) 234-5678',
        email: 'marcus.vance@95startracking.com',
        vehicle: 'Cadillac Escalade ESV',
        licensePlate: '95STR-01',
        active: true,
        createdAt: new Date().toISOString()
      },
      {
        id: 'drv_1788179765343_58ef75',
        name: 'Elena Rostova',
        phone: '+1 (555) 345-6789',
        email: 'elena.rostova@95startracking.com',
        vehicle: 'Lincoln Navigator L',
        licensePlate: '95STR-02',
        active: true,
        createdAt: new Date().toISOString()
      },
      {
        id: 'drv_1788179765344_67fa86',
        name: 'David Chen',
        phone: '+1 (555) 456-7890',
        email: 'david.chen@95startracking.com',
        vehicle: 'BMW 750i xDrive',
        licensePlate: '95STR-03',
        active: true,
        createdAt: new Date().toISOString()
      }
    ];

    for (const d of defaultDrivers) {
      if (!this.drivers.has(d.id)) {
        this.drivers.set(d.id, d);
      }
    }
  }

  private generateToken(prefix: string): string {
    const random = crypto.randomBytes(16).toString('hex');
    return `${prefix}_${random}`;
  }

  // Session Management
  createSession(): string {
    const sessionToken = crypto.randomBytes(32).toString('hex');
    this.sessions.add(sessionToken);
    this.persistToDisk();
    return sessionToken;
  }

  validateSession(token?: string): boolean {
    if (!token) return false;
    return this.sessions.has(token);
  }

  revokeSession(token?: string): void {
    if (token) {
      this.sessions.delete(token);
      this.persistToDisk();
    }
  }

  // Ride Operations
  async createRide(data: { 
    reservationId: string; 
    passengerName: string; 
    passengerEmail: string;
    additionalPassengerEmails?: string[];
    driverId?: string;
    driverName?: string;
    driverPhone?: string;
    rideDate?: string;
    rideTime?: string;
    affiliateName?: string;
    affiliateId?: string;
    affiliateEmail?: string;
    pickupLocation?: string;
    dropoffLocation?: string;
  }): Promise<Ride> {
    if (!data.reservationId || !data.passengerName || !data.passengerEmail) {
      throw new Error('Reservation ID, Passenger Name, and Passenger Email are required to create a ride.');
    }

    const id = `ride_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date();
    const createdTime = now.toISOString();

    const driverToken = this.generateToken('drv');
    const passengerToken = this.generateToken('pas');
    const adminToken = this.generateToken('adm');

    let assignedDriverName = data.driverName;
    let assignedDriverPhone = data.driverPhone;
    if (data.driverId) {
      const d = this.drivers.get(data.driverId);
      if (d) {
        assignedDriverName = d.name;
        assignedDriverPhone = d.phone;
      }
    }

    let resolvedAffiliateEmail = data.affiliateEmail ? data.affiliateEmail.trim().toLowerCase() : undefined;
    if (!resolvedAffiliateEmail && data.affiliateId) {
      const aff = this.affiliates.get(data.affiliateId);
      if (aff && aff.email) {
        resolvedAffiliateEmail = aff.email.trim().toLowerCase();
      }
    }

    const cleanAdditionalEmails: string[] = [];
    if (Array.isArray(data.additionalPassengerEmails)) {
      for (const email of data.additionalPassengerEmails) {
        if (email && email.trim()) {
          const clean = email.trim().toLowerCase();
          if (!cleanAdditionalEmails.includes(clean)) {
            cleanAdditionalEmails.push(clean);
          }
        }
      }
    }

    const ride: Ride = {
      id,
      reservationId: data.reservationId.trim(),
      passengerName: data.passengerName.trim(),
      passengerEmail: data.passengerEmail.trim(),
      additionalPassengerEmails: cleanAdditionalEmails,
      driverId: data.driverId || undefined,
      driverName: assignedDriverName || undefined,
      driverPhone: assignedDriverPhone || undefined,
      currentStatus: 'created',
      createdAt: createdTime,
      updatedAt: createdTime,
      rideDate: data.rideDate ? String(data.rideDate).trim() : undefined,
      rideTime: data.rideTime ? String(data.rideTime).trim() : undefined,
      pickupLocation: data.pickupLocation ? String(data.pickupLocation).trim() : undefined,
      dropoffLocation: data.dropoffLocation ? String(data.dropoffLocation).trim() : undefined,
      affiliateName: data.affiliateName ? String(data.affiliateName).trim() : undefined,
      affiliateId: data.affiliateId ? String(data.affiliateId).trim() : undefined,
      affiliateEmail: resolvedAffiliateEmail,
      tokens: {
        driverToken,
        passengerToken,
        adminToken,
        createdAt: createdTime
      },
      events: []
    };

    // Record authoritative initial 'created' status event
    const initialEventId = `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const initialEvent: RideStatusEvent = {
      id: initialEventId,
      rideId: id,
      reservationId: data.reservationId.trim(),
      status: 'created',
      startedAt: createdTime,
      endedAt: undefined,
      driverId: data.driverId || undefined,
      driverName: assignedDriverName || undefined,
      createdAt: createdTime
    };
    ride.events = [initialEvent];
    this.events.set(initialEvent.id, initialEvent);

    // Store in-memory map
    this.rides.set(id, ride);

    // Register permanent token mappings
    this.tokens.set(driverToken, { token: driverToken, rideId: id, type: 'driver', createdAt: createdTime });
    this.tokens.set(passengerToken, { token: passengerToken, rideId: id, type: 'passenger', createdAt: createdTime });
    this.tokens.set(adminToken, { token: adminToken, rideId: id, type: 'admin', createdAt: createdTime });

    // Persist to local mirror
    this.persistToDisk();

    // Persist to Supabase PostgreSQL (ride row first to satisfy foreign key on ride_status_events) & Cloud Firestore
    await Promise.all([
      this.syncRideToSupabase(ride),
      this.syncRideToFirestore(ride)
    ]);

    console.log(`[Database] Successfully saved permanent ride ${ride.reservationId} (ID: ${ride.id}).`);
    return ride;
  }

  async deleteRide(rideId: string): Promise<{ success: boolean; error?: string }> {
    const ride = this.rides.get(rideId);
    if (!ride) {
      return { success: false, error: 'Ride not found in database.' };
    }

    if (ride.tokens) {
      if (ride.tokens.driverToken) this.tokens.delete(ride.tokens.driverToken);
      if (ride.tokens.passengerToken) this.tokens.delete(ride.tokens.passengerToken);
      if (ride.tokens.adminToken) this.tokens.delete(ride.tokens.adminToken);
    }

    if (Array.isArray(ride.events)) {
      for (const evt of ride.events) {
        if (evt.id) this.events.delete(evt.id);
      }
    }

    this.rides.delete(rideId);
    this.persistToDisk();
    await Promise.all([
      this.deleteRideFromSupabase(rideId),
      this.deleteRideFromFirestore(rideId)
    ]);

    console.log(`[Database] Manually deleted ride ${ride.reservationId} (ID: ${rideId}).`);
    return { success: true };
  }

  async assignDriverToRide(
    rideId: string, 
    driverId?: string, 
    driverName?: string, 
    driverPhone?: string,
    additionalPassengerEmails?: string[]
  ): Promise<{ success: boolean; ride?: Ride; error?: string; isNewAssignment?: boolean }> {
    const ride = this.rides.get(rideId);
    if (!ride) {
      return { success: false, error: 'Ride not found' };
    }

    const previousDriverId = ride.driverId;
    const isNewAssignment = Boolean(driverId && driverId !== previousDriverId);

    if (!driverId) {
      ride.driverId = undefined;
      ride.driverName = undefined;
      ride.driverPhone = undefined;
    } else {
      const driver = this.drivers.get(driverId);
      ride.driverId = driverId;
      ride.driverName = driver ? driver.name : driverName;
      ride.driverPhone = driver ? driver.phone : driverPhone;
    }

    if (Array.isArray(additionalPassengerEmails)) {
      const cleanAdditional: string[] = [];
      for (const email of additionalPassengerEmails) {
        if (email && email.trim()) {
          const clean = email.trim().toLowerCase();
          if (!cleanAdditional.includes(clean)) {
            cleanAdditional.push(clean);
          }
        }
      }
      ride.additionalPassengerEmails = cleanAdditional;
    }

    ride.updatedAt = new Date().toISOString();
    this.persistToDisk();
    await Promise.all([
      this.syncRideToSupabase(ride),
      this.syncRideToFirestore(ride)
    ]);
    return { success: true, ride, isNewAssignment };
  }

  async updateAdditionalPassengerEmails(rideId: string, emails: string[]): Promise<Ride | null> {
    const ride = this.rides.get(rideId);
    if (!ride) return null;

    const cleanAdditional: string[] = [];
    if (Array.isArray(emails)) {
      for (const email of emails) {
        if (email && email.trim()) {
          const clean = email.trim().toLowerCase();
          if (!cleanAdditional.includes(clean)) {
            cleanAdditional.push(clean);
          }
        }
      }
    }

    ride.additionalPassengerEmails = cleanAdditional;
    ride.updatedAt = new Date().toISOString();
    this.persistToDisk();
    await Promise.all([
      this.syncRideToSupabase(ride),
      this.syncRideToFirestore(ride)
    ]);
    return ride;
  }

  async recordEmailDispatch(rideId: string, record: EmailDispatchRecord, driverId?: string): Promise<void> {
    const ride = this.rides.get(rideId);
    if (!ride) return;

    ride.lastEmailDispatchedAt = record.sentAt;
    ride.lastAssignedDriverIdForEmail = driverId || ride.driverId;
    ride.emailDispatchStatus = record;
    this.persistToDisk();
    await Promise.all([
      this.syncRideToSupabase(ride),
      this.syncRideToFirestore(ride)
    ]);
  }

  // Driver Operations
  getAllDrivers(): Driver[] {
    return Array.from(this.drivers.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  getDriverById(id: string): Driver | null {
    return this.drivers.get(id) || null;
  }

  async createDriver(data: { name: string; phone?: string; email?: string; vehicle?: string; licensePlate?: string }): Promise<Driver> {
    const id = `drv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const driver: Driver = {
      id,
      name: data.name.trim(),
      phone: data.phone?.trim() || undefined,
      email: data.email?.trim() || undefined,
      vehicle: data.vehicle?.trim() || undefined,
      licensePlate: data.licensePlate?.trim() || undefined,
      active: true,
      createdAt: new Date().toISOString()
    };
    this.drivers.set(id, driver);
    this.persistToDisk();
    await Promise.all([
      this.syncDriverToSupabase(driver),
      this.syncDriverToFirestore(driver)
    ]);
    return driver;
  }

  async updateDriver(id: string, data: Partial<Driver>): Promise<Driver | null> {
    const driver = this.drivers.get(id);
    if (!driver) return null;

    if (data.name !== undefined) driver.name = data.name.trim();
    if (data.phone !== undefined) driver.phone = data.phone?.trim();
    if (data.email !== undefined) driver.email = data.email?.trim();
    if (data.vehicle !== undefined) driver.vehicle = data.vehicle?.trim();
    if (data.licensePlate !== undefined) driver.licensePlate = data.licensePlate?.trim();
    if (data.active !== undefined) driver.active = data.active;

    for (const ride of this.rides.values()) {
      if (ride.driverId === id) {
        if (data.name !== undefined) ride.driverName = driver.name;
        if (data.phone !== undefined) ride.driverPhone = driver.phone;
        await Promise.all([
          this.syncRideToSupabase(ride),
          this.syncRideToFirestore(ride)
        ]);
      }
    }

    this.persistToDisk();
    await Promise.all([
      this.syncDriverToSupabase(driver),
      this.syncDriverToFirestore(driver)
    ]);
    return driver;
  }

  async deleteDriver(id: string): Promise<boolean> {
    const deleted = this.drivers.delete(id);
    if (deleted) {
      for (const ride of this.rides.values()) {
        if (ride.driverId === id) {
          ride.driverId = undefined;
          await Promise.all([
            this.syncRideToSupabase(ride),
            this.syncRideToFirestore(ride)
          ]);
        }
      }
      this.persistToDisk();
      await Promise.all([
        this.deleteDriverFromSupabase(id),
        this.deleteDriverFromFirestore(id)
      ]);
    }
    return deleted;
  }

  // Affiliate Operations
  getAllAffiliates(): Affiliate[] {
    return Array.from(this.affiliates.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Retrieves affiliates directly from the active persistent database(s) and merges safely
   * into memory so cold starts, multi-instance deployments, or delayed syncs never return an empty list.
   */
  async getAllAffiliatesSynced(): Promise<Affiliate[]> {
    let changed = false;
    const errors: string[] = [];

    const supabaseConfigured = isSupabaseConfigured();
    if (supabaseConfigured) {
      const supabase = getSupabaseClient();
      if (supabase) {
        if (this.supabaseAffiliateStorage !== 'settings') {
          const resAff = await this.fetchAllSupabaseRows(supabase, 'affiliates');
          if (!resAff.error && Array.isArray(resAff.data)) {
            this.supabaseAffiliateStorage = 'table';
            for (const row of resAff.data) {
              const a = this.rowToAffiliate(row);
              if (a && this.mergeAffiliateIntoMap(a)) changed = true;
            }
          } else if (this.isMissingSupabaseTableError(resAff.error)) {
            this.supabaseAffiliateStorage = 'settings';
            const settingsRes = await this.readAffiliatesFromSupabaseSettings(supabase);
            if (settingsRes.tableMissing) {
              this.supabaseAffiliateStorage = 'missing';
            } else if (settingsRes.error) {
              errors.push(`Supabase: ${settingsRes.error}`);
            } else {
              for (const a of settingsRes.affiliates) {
                if (this.mergeAffiliateIntoMap(a)) changed = true;
              }
            }
          } else if (resAff.error) {
            errors.push(`Supabase: ${resAff.error.message}`);
            console.error('[Database] Live affiliate fetch from Supabase failed:', resAff.error.message);
          }
        } else {
          const settingsRes = await this.readAffiliatesFromSupabaseSettings(supabase);
          if (settingsRes.tableMissing) {
            this.supabaseAffiliateStorage = 'missing';
          } else if (settingsRes.error) {
            errors.push(`Supabase: ${settingsRes.error}`);
            console.error('[Database] Live affiliate fetch from Supabase system_settings failed:', settingsRes.error);
          } else {
            for (const a of settingsRes.affiliates) {
              if (this.mergeAffiliateIntoMap(a)) changed = true;
            }
          }
        }
      }
    }

    const fsDb = getFirestoreServer();
    if (fsDb) {
      try {
        const affiliatesSnap = await getDocs(collection(fsDb, 'affiliates'));
        for (const docSnap of affiliatesSnap.docs) {
          const a = this.rowToAffiliate({ id: docSnap.id, ...docSnap.data() });
          if (a && this.mergeAffiliateIntoMap(a)) changed = true;
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        errors.push(`Firestore: ${msg}`);
        console.error('[Database] Live affiliate fetch from Firestore failed:', msg);
      }
    }

    if (changed) {
      this.persistToDisk();
    }

    // Only throw if zero affiliates are cached AND every configured database actually errored
    if (this.affiliates.size === 0 && errors.length > 0 && ((supabaseConfigured && !fsDb) || (!supabaseConfigured && fsDb) || errors.length >= 2)) {
      throw new Error(`Failed to load affiliates from database (${errors.join('; ')})`);
    }

    return this.getAllAffiliates();
  }

  getAffiliateById(id: string): Affiliate | null {
    return this.affiliates.get(id) || null;
  }

  async createAffiliate(data: { name: string; phone?: string; email?: string; company?: string; notes?: string }): Promise<Affiliate> {
    const id = `aff_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const affiliate: Affiliate = {
      id,
      name: data.name.trim(),
      phone: data.phone?.trim() || undefined,
      email: data.email?.trim() || undefined,
      company: data.company?.trim() || undefined,
      notes: data.notes?.trim() || undefined,
      active: true,
      createdAt: now,
      updatedAt: now
    };

    const supabaseConfigured = isSupabaseConfigured();
    const firestoreActive = Boolean(getFirestoreServer());
    const errors: string[] = [];
    let supabaseSaved = false;
    let supabaseTableMissing = false;
    let firestoreSaved = false;

    if (supabaseConfigured) {
      const spRes = await this.writeAffiliateToSupabase(affiliate);
      supabaseSaved = spRes.success;
      supabaseTableMissing = Boolean(spRes.tableMissing);
      if (!spRes.success) {
        errors.push(`Supabase: ${spRes.error || 'Unknown error'}`);
        // If Supabase has a real error (not just missing tables while Firestore is active), fail immediately
        if (!supabaseTableMissing || !firestoreActive) {
          throw new Error(`Failed to permanently save affiliate to database (${errors.join('; ')})`);
        }
      }
    }

    if (firestoreActive) {
      const fsRes = await this.writeAffiliateToFirestore(affiliate);
      firestoreSaved = fsRes.success;
      if (!fsRes.success) {
        errors.push(`Firestore: ${fsRes.error || 'Unknown error'}`);
        if (!supabaseSaved) {
          throw new Error(`Failed to permanently save affiliate to database (${errors.join('; ')})`);
        }
      }
    }

    if (supabaseConfigured && !supabaseSaved && !firestoreSaved) {
      throw new Error(`Failed to permanently save affiliate to database (${errors.join('; ')})`);
    }

    this.affiliates.set(id, affiliate);
    const diskSaved = this.persistToDisk();

    if (!supabaseConfigured && !firestoreActive && !diskSaved) {
      this.affiliates.delete(id);
      throw new Error('Failed to save affiliate to persistent storage.');
    }

    console.log(`[Database] Permanently saved affiliate "${affiliate.name}" (${id}) — Supabase: ${supabaseConfigured ? (supabaseSaved ? 'saved' : supabaseTableMissing ? 'missing-table' : 'failed') : 'n/a'}, Firestore: ${firestoreActive ? (firestoreSaved ? 'saved' : 'failed') : 'n/a'}, Disk: ${diskSaved}`);
    return affiliate;
  }

  async updateAffiliate(id: string, data: Partial<Affiliate>): Promise<Affiliate | null> {
    const existing = this.affiliates.get(id);
    if (!existing) return null;

    const updated: Affiliate = {
      ...existing,
      name: data.name !== undefined ? data.name.trim() : existing.name,
      phone: data.phone !== undefined ? (data.phone?.trim() || undefined) : existing.phone,
      email: data.email !== undefined ? (data.email?.trim() || undefined) : existing.email,
      company: data.company !== undefined ? (data.company?.trim() || undefined) : existing.company,
      notes: data.notes !== undefined ? (data.notes?.trim() || undefined) : existing.notes,
      active: data.active !== undefined ? data.active : existing.active,
      updatedAt: new Date().toISOString()
    };

    const supabaseConfigured = isSupabaseConfigured();
    const firestoreActive = Boolean(getFirestoreServer());
    const errors: string[] = [];
    let supabaseSaved = false;
    let supabaseTableMissing = false;
    let firestoreSaved = false;

    if (supabaseConfigured) {
      const spRes = await this.writeAffiliateToSupabase(updated);
      supabaseSaved = spRes.success;
      supabaseTableMissing = Boolean(spRes.tableMissing);
      if (!spRes.success) {
        errors.push(`Supabase: ${spRes.error || 'Unknown error'}`);
        if (!supabaseTableMissing || !firestoreActive) {
          throw new Error(`Failed to permanently update affiliate in database (${errors.join('; ')})`);
        }
      }
    }

    if (firestoreActive) {
      const fsRes = await this.writeAffiliateToFirestore(updated);
      firestoreSaved = fsRes.success;
      if (!fsRes.success) {
        errors.push(`Firestore: ${fsRes.error || 'Unknown error'}`);
        if (!supabaseSaved) {
          throw new Error(`Failed to permanently update affiliate in database (${errors.join('; ')})`);
        }
      }
    }

    if (supabaseConfigured && !supabaseSaved && !firestoreSaved) {
      throw new Error(`Failed to permanently update affiliate in database (${errors.join('; ')})`);
    }

    this.affiliates.set(id, updated);

    for (const ride of this.rides.values()) {
      if (ride.affiliateId === id) {
        if (data.name !== undefined) ride.affiliateName = updated.name;
        await Promise.all([
          this.syncRideToSupabase(ride),
          this.syncRideToFirestore(ride)
        ]);
      }
    }

    this.persistToDisk();
    return updated;
  }

  async deleteAffiliate(id: string): Promise<boolean> {
    const existing = this.affiliates.get(id);
    if (!existing) return false;

    const supabaseConfigured = isSupabaseConfigured();
    const firestoreActive = Boolean(getFirestoreServer());
    const errors: string[] = [];
    let supabaseDeleted = false;
    let supabaseTableMissing = false;
    let firestoreDeleted = false;

    if (supabaseConfigured) {
      const spRes = await this.removeAffiliateFromSupabase(id);
      supabaseDeleted = spRes.success;
      supabaseTableMissing = Boolean(spRes.tableMissing);
      if (!spRes.success) {
        errors.push(`Supabase: ${spRes.error || 'Unknown error'}`);
        if (!supabaseTableMissing || !firestoreActive) {
          throw new Error(`Failed to delete affiliate from database (${errors.join('; ')})`);
        }
      }
    }

    if (firestoreActive) {
      const fsRes = await this.removeAffiliateFromFirestore(id);
      firestoreDeleted = fsRes.success;
      if (!fsRes.success) {
        errors.push(`Firestore: ${fsRes.error || 'Unknown error'}`);
        if (!supabaseDeleted) {
          throw new Error(`Failed to delete affiliate from database (${errors.join('; ')})`);
        }
      }
    }

    if (supabaseConfigured && !supabaseDeleted && !firestoreDeleted) {
      throw new Error(`Failed to delete affiliate from database (${errors.join('; ')})`);
    }

    this.affiliates.delete(id);
    for (const ride of this.rides.values()) {
      if (ride.affiliateId === id) {
        ride.affiliateId = undefined;
        ride.affiliateName = undefined;
        await Promise.all([
          this.syncRideToSupabase(ride),
          this.syncRideToFirestore(ride)
        ]);
      }
    }
    this.persistToDisk();
    return true;
  }

  private async fetchAllSupabaseRows(
    supabase: any,
    tableName: string,
    orderBy?: { column: string; ascending: boolean }
  ): Promise<{ data: any[] | null; error: any }> {
    const pageSize = 1000;
    const allRows: any[] = [];
    let from = 0;

    while (true) {
      let query = supabase.from(tableName).select('*');
      if (orderBy) {
        query = query.order(orderBy.column, { ascending: orderBy.ascending });
      }
      query = query.range(from, from + pageSize - 1);

      const { data, error } = await query;
      if (error) {
        return { data: allRows.length > 0 ? allRows : null, error };
      }
      if (!Array.isArray(data) || data.length === 0) {
        break;
      }
      allRows.push(...data);
      if (data.length < pageSize) {
        break;
      }
      from += pageSize;
    }

    return { data: allRows, error: null };
  }

  private statusProgressRank(status?: RideStatus): number {
    if (!status || status === 'created') return 0;
    const idx = STATUS_SEQUENCE.indexOf(status);
    return idx >= 0 ? idx + 1 : 0;
  }

  private mergeEventLists(...lists: (RideStatusEvent[] | undefined)[]): RideStatusEvent[] {
    const eventMap = new Map<string, RideStatusEvent>();

    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const evt of list) {
        if (!evt || !evt.startedAt) continue;
        const key = evt.status || evt.id;
        const existing = eventMap.get(key);
        if (!existing) {
          eventMap.set(key, { ...evt });
        } else {
          // Prefer whichever record is richer (has endedAt / durationSeconds / comment), without losing startedAt
          const merged: RideStatusEvent = {
            ...existing,
            ...evt,
            id: existing.id || evt.id,
            startedAt: existing.startedAt || evt.startedAt,
            endedAt: evt.endedAt || existing.endedAt,
            durationSeconds: evt.durationSeconds !== undefined ? evt.durationSeconds : existing.durationSeconds,
            comment: evt.comment || existing.comment,
            driverId: evt.driverId || existing.driverId,
            driverName: evt.driverName || existing.driverName,
            createdAt: existing.createdAt || evt.createdAt
          };
          eventMap.set(key, merged);
        }
      }
    }

    return Array.from(eventMap.values()).sort((a, b) => {
      const timeDiff = (new Date(a.startedAt).getTime() || 0) - (new Date(b.startedAt).getTime() || 0);
      if (timeDiff !== 0) return timeDiff;
      return this.statusProgressRank(a.status) - this.statusProgressRank(b.status);
    });
  }

  /**
   * Authoritative helper to ensure a ride has its complete status transition events populated,
   * chronologically sorted, and synchronized with the in-memory audit log.
   */
  public ensureRideEvents(ride: Ride): Ride {
    if (!ride) return ride;

    const matchingInMemory: RideStatusEvent[] = [];
    for (const evt of this.events.values()) {
      if (evt && (evt.rideId === ride.id || (ride.reservationId && evt.reservationId === ride.reservationId))) {
        matchingInMemory.push(evt);
      }
    }

    ride.events = this.mergeEventLists(matchingInMemory, ride.events);
    for (const evt of ride.events) {
      if (evt && evt.id) {
        this.events.set(evt.id, evt);
      }
    }

    if (ride.currentStatus === 'done' && !ride.completedAt) {
      const doneEvt = ride.events.find(e => e.status === 'done');
      if (doneEvt?.startedAt) {
        ride.completedAt = doneEvt.startedAt;
      }
    }
    return ride;
  }

  getRides(filter?: { search?: string; status?: string; fromDate?: string; toDate?: string }): Ride[] {
    let list = Array.from(this.rides.values()).map(r => this.ensureRideEvents(r));

    list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    if (!filter) return list;

    if (filter.search) {
      const q = filter.search.toLowerCase().trim();
      list = list.filter(r => 
        r.reservationId.toLowerCase().includes(q) ||
        r.passengerName.toLowerCase().includes(q) ||
        r.passengerEmail.toLowerCase().includes(q) ||
        (r.driverName && r.driverName.toLowerCase().includes(q))
      );
    }

    if (filter.status && filter.status !== 'all') {
      if (filter.status === 'active') {
        list = list.filter(r => r.currentStatus !== 'done');
      } else if (filter.status === 'completed') {
        list = list.filter(r => r.currentStatus === 'done');
      } else {
        list = list.filter(r => r.currentStatus === filter.status);
      }
    }

    if (filter.fromDate) {
      const from = new Date(filter.fromDate).getTime();
      list = list.filter(r => new Date(r.createdAt).getTime() >= from);
    }

    if (filter.toDate) {
      const to = new Date(filter.toDate).getTime() + (24 * 60 * 60 * 1000);
      list = list.filter(r => new Date(r.createdAt).getTime() <= to);
    }

    return list;
  }

  getRideById(id: string): Ride | null {
    const r = this.rides.get(id);
    return r ? this.ensureRideEvents(r) : null;
  }

  getRideByToken(token: string): { 
    ride: Ride; 
    type: 'driver' | 'passenger' | 'admin';
    isExpired: boolean;
  } | null {
    if (!token) return null;
    const cleanToken = token.trim();
    if (!cleanToken) return null;

    let mapping = this.tokens.get(cleanToken);

    if (!mapping) {
      for (const [rId, r] of this.rides.entries()) {
        if (r.tokens?.driverToken === cleanToken) {
          mapping = { token: cleanToken, rideId: rId, type: 'driver', createdAt: r.createdAt };
          this.tokens.set(cleanToken, mapping);
          break;
        }
        if (r.tokens?.passengerToken === cleanToken) {
          mapping = { token: cleanToken, rideId: rId, type: 'passenger', createdAt: r.createdAt };
          this.tokens.set(cleanToken, mapping);
          break;
        }
        if (r.tokens?.adminToken === cleanToken) {
          mapping = { token: cleanToken, rideId: rId, type: 'admin', createdAt: r.createdAt };
          this.tokens.set(cleanToken, mapping);
          break;
        }
      }
    }

    if (!mapping || mapping.revokedAt) return null;

    const ride = this.rides.get(mapping.rideId);
    if (!ride) return null;

    return { 
      ride: this.ensureRideEvents(ride), 
      type: mapping.type,
      isExpired: false
    };
  }

  async updateRideStatus(token: string, newStatus: RideStatus, comment?: string): Promise<{ success: boolean; ride?: Ride; error?: string }> {
    const cleanToken = (token || '').trim();
    let mapping = this.tokens.get(cleanToken);
    if (!mapping) {
      const byToken = this.getRideByToken(cleanToken);
      if (byToken) {
        mapping = { token: cleanToken, rideId: byToken.ride.id, type: byToken.type, createdAt: byToken.ride.createdAt };
      }
    }

    if (!mapping || mapping.revokedAt || (mapping.type !== 'driver' && mapping.type !== 'admin')) {
      return { success: false, error: 'Invalid or revoked tracking token.' };
    }

    const ride = this.rides.get(mapping.rideId);
    if (!ride) {
      return { success: false, error: 'Ride not found in database.' };
    }

    // Ensure all existing events are present before progressing
    this.ensureRideEvents(ride);

    const cleanComment = typeof comment === 'string' && comment.trim().length > 0 ? comment.trim() : undefined;

    // 1. Idempotency protection: Prevent duplicate entries if the same status is submitted again
    if (ride.currentStatus === newStatus) {
      const existingStageEvent = (ride.events || []).find(e => e.status === newStatus);
      if (existingStageEvent && cleanComment && cleanComment !== existingStageEvent.comment) {
        existingStageEvent.comment = cleanComment;
        this.events.set(existingStageEvent.id, existingStageEvent);
        this.persistToDisk();
        await Promise.all([
          this.syncRideToSupabase(ride),
          this.syncRideToFirestore(ride)
        ]);
      }
      return { success: true, ride: this.ensureRideEvents(ride) };
    }

    if (ride.currentStatus === 'done') {
      return { success: false, error: 'Ride is already completed.' };
    }

    const currentIndex = STATUS_SEQUENCE.indexOf(ride.currentStatus);
    const targetIndex = STATUS_SEQUENCE.indexOf(newStatus);

    if (targetIndex === -1) {
      return { success: false, error: 'Invalid status target.' };
    }

    if (ride.currentStatus === 'created') {
      if (targetIndex !== 0) {
        return { success: false, error: 'Ride must start with "Getting Ready".' };
      }
    } else {
      if (targetIndex !== currentIndex + 1) {
        return { success: false, error: `Invalid status progression. Next required status is "${STATUS_LABELS[STATUS_SEQUENCE[currentIndex + 1]]}".` };
      }
    }

    // Server-side UTC ISO 8601 timestamp
    const now = new Date().toISOString();

    // Close previous active event duration if not already ended
    if (ride.events.length > 0) {
      const lastEvent = ride.events[ride.events.length - 1];
      if (!lastEvent.endedAt) {
        lastEvent.endedAt = now;
        const durationSec = Math.round((new Date(now).getTime() - new Date(lastEvent.startedAt).getTime()) / 1000);
        lastEvent.durationSeconds = Math.max(0, durationSec);
        if (lastEvent.id) {
          this.events.set(lastEvent.id, lastEvent);
        }
      }
    }

    const eventId = `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const newEvent: RideStatusEvent = {
      id: eventId,
      rideId: ride.id,
      reservationId: ride.reservationId,
      status: newStatus,
      startedAt: now,
      comment: cleanComment,
      driverId: ride.driverId,
      driverName: ride.driverName,
      createdAt: now
    };

    if (newStatus === 'done') {
      newEvent.endedAt = now;
      newEvent.durationSeconds = 0;
      ride.completedAt = now;
    }

    ride.events.push(newEvent);
    this.events.set(newEvent.id, newEvent);

    ride.currentStatus = newStatus;
    ride.updatedAt = now;

    this.persistToDisk();
    await Promise.all([
      this.syncRideToSupabase(ride),
      this.syncRideToFirestore(ride)
    ]);
    return { success: true, ride: this.ensureRideEvents(ride) };
  }

  /**
   * Allows authenticated Admin to update or advance a ride's status by its ride ID directly.
   * Records the exact server-side timestamp and persists to disk, Supabase, and Firestore.
   */
  async updateRideStatusByRideId(rideId: string, newStatus: RideStatus, comment?: string, actorName?: string): Promise<{ success: boolean; ride?: Ride; error?: string }> {
    const ride = this.rides.get(rideId);
    if (!ride) {
      return { success: false, error: 'Ride not found in database.' };
    }

    this.ensureRideEvents(ride);

    const cleanComment = typeof comment === 'string' && comment.trim().length > 0 ? comment.trim() : undefined;

    // Idempotency: If already at target status, return existing record
    if (ride.currentStatus === newStatus) {
      const existingStageEvent = (ride.events || []).find(e => e.status === newStatus);
      if (existingStageEvent && cleanComment && cleanComment !== existingStageEvent.comment) {
        existingStageEvent.comment = cleanComment;
        this.events.set(existingStageEvent.id, existingStageEvent);
        this.persistToDisk();
        await Promise.all([
          this.syncRideToSupabase(ride),
          this.syncRideToFirestore(ride)
        ]);
      }
      return { success: true, ride: this.ensureRideEvents(ride) };
    }

    if (ride.currentStatus === 'done') {
      return { success: false, error: 'Ride is already completed.' };
    }

    const currentIndex = STATUS_SEQUENCE.indexOf(ride.currentStatus);
    const targetIndex = STATUS_SEQUENCE.indexOf(newStatus);

    if (targetIndex === -1) {
      return { success: false, error: 'Invalid status target.' };
    }

    if (ride.currentStatus === 'created') {
      if (targetIndex !== 0) {
        return { success: false, error: 'Ride must start with "Getting Ready".' };
      }
    } else {
      if (targetIndex !== currentIndex + 1) {
        return { success: false, error: `Invalid status progression. Next required status is "${STATUS_LABELS[STATUS_SEQUENCE[currentIndex + 1]]}".` };
      }
    }

    const now = new Date().toISOString();

    if (ride.events.length > 0) {
      const lastEvent = ride.events[ride.events.length - 1];
      if (!lastEvent.endedAt) {
        lastEvent.endedAt = now;
        const durationSec = Math.round((new Date(now).getTime() - new Date(lastEvent.startedAt).getTime()) / 1000);
        lastEvent.durationSeconds = Math.max(0, durationSec);
        if (lastEvent.id) {
          this.events.set(lastEvent.id, lastEvent);
        }
      }
    }

    const eventId = `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const newEvent: RideStatusEvent = {
      id: eventId,
      rideId: ride.id,
      reservationId: ride.reservationId,
      status: newStatus,
      startedAt: now,
      comment: cleanComment,
      driverId: ride.driverId,
      driverName: ride.driverName || actorName,
      createdAt: now
    };

    if (newStatus === 'done') {
      newEvent.endedAt = now;
      newEvent.durationSeconds = 0;
      ride.completedAt = now;
    }

    ride.events.push(newEvent);
    this.events.set(newEvent.id, newEvent);

    ride.currentStatus = newStatus;
    ride.updatedAt = now;

    this.persistToDisk();
    await Promise.all([
      this.syncRideToSupabase(ride),
      this.syncRideToFirestore(ride)
    ]);
    return { success: true, ride: this.ensureRideEvents(ride) };
  }

  async regenerateToken(rideId: string, type: 'driver' | 'passenger' | 'admin' | 'all'): Promise<{ success: boolean; tokens?: TrackingTokens; error?: string }> {
    const ride = this.rides.get(rideId);
    if (!ride) return { success: false, error: 'Ride not found in database.' };

    const now = new Date();
    const createdTime = now.toISOString();

    if (type === 'driver' || type === 'all') {
      const old = this.tokens.get(ride.tokens.driverToken);
      if (old) old.revokedAt = createdTime;

      const newToken = this.generateToken('drv');
      ride.tokens.driverToken = newToken;
      this.tokens.set(newToken, { token: newToken, rideId, type: 'driver', createdAt: createdTime });
    }

    if (type === 'passenger' || type === 'all') {
      const old = this.tokens.get(ride.tokens.passengerToken);
      if (old) old.revokedAt = createdTime;

      const newToken = this.generateToken('pas');
      ride.tokens.passengerToken = newToken;
      this.tokens.set(newToken, { token: newToken, rideId, type: 'passenger', createdAt: createdTime });
    }

    if (type === 'admin' || type === 'all') {
      const old = this.tokens.get(ride.tokens.adminToken);
      if (old) old.revokedAt = createdTime;

      const newToken = this.generateToken('adm');
      ride.tokens.adminToken = newToken;
      this.tokens.set(newToken, { token: newToken, rideId, type: 'admin', createdAt: createdTime });
    }

    ride.updatedAt = createdTime;
    this.persistToDisk();
    await this.syncRideToFirestore(ride);
    return { success: true, tokens: ride.tokens };
  }

  getStats() {
    const rides = Array.from(this.rides.values());
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    const currentDate = now.getDate();

    const totalRides = rides.length;
    const todayRides = rides.filter(r => {
      const d = new Date(r.createdAt);
      return d.getFullYear() === currentYear &&
             d.getMonth() === currentMonth &&
             d.getDate() === currentDate;
    }).length;
    const activeRides = rides.filter(r => r.currentStatus !== 'done').length;
    const completedRides = rides.filter(r => r.currentStatus === 'done').length;

    return {
      totalRides,
      todayRides,
      activeRides,
      completedRides
    };
  }

  getAdminEmails(): string[] {
    return [...this.adminEmails];
  }

  async setAdminEmails(emails: string[]): Promise<string[]> {
    const cleanList: string[] = [];
    if (Array.isArray(emails)) {
      for (const email of emails) {
        if (email && email.trim()) {
          const clean = email.trim().toLowerCase();
          if (!cleanList.includes(clean)) {
            cleanList.push(clean);
          }
        }
      }
    }
    this.adminEmails = cleanList;
    this.persistToDisk();
    await Promise.all([
      this.syncAdminEmailsToSupabase(this.adminEmails),
      this.syncAdminEmailsToFirestore(this.adminEmails)
    ]);
    return [...this.adminEmails];
  }

  async addAdminEmail(email: string): Promise<string[]> {
    if (!email || !email.trim()) return [...this.adminEmails];
    const clean = email.trim().toLowerCase();
    if (!this.adminEmails.includes(clean)) {
      this.adminEmails.push(clean);
      this.persistToDisk();
      await Promise.all([
        this.syncAdminEmailsToSupabase(this.adminEmails),
        this.syncAdminEmailsToFirestore(this.adminEmails)
      ]);
    }
    return [...this.adminEmails];
  }

  async removeAdminEmail(email: string): Promise<string[]> {
    if (!email || !email.trim()) return [...this.adminEmails];
    const clean = email.trim().toLowerCase();
    this.adminEmails = this.adminEmails.filter(e => e.toLowerCase() !== clean);
    this.persistToDisk();
    await Promise.all([
      this.syncAdminEmailsToSupabase(this.adminEmails),
      this.syncAdminEmailsToFirestore(this.adminEmails)
    ]);
    return [...this.adminEmails];
  }

  // Company Branding & Custom Logo
  getBranding(): CompanyBranding {
    return { ...this.branding };
  }

  async updateBranding(updates: Partial<CompanyBranding>): Promise<CompanyBranding> {
    this.branding = {
      ...this.branding,
      ...updates,
      companyName: updates.companyName ? updates.companyName.trim() : this.branding.companyName,
      tagline: updates.tagline !== undefined ? updates.tagline.trim() : this.branding.tagline,
      logoUrl: updates.logoUrl !== undefined ? updates.logoUrl : this.branding.logoUrl,
      timeZone: updates.timeZone !== undefined ? updates.timeZone : this.branding.timeZone,
      updatedAt: new Date().toISOString()
    };
    this.persistToDisk();
    await Promise.all([
      this.syncBrandingToSupabase(this.branding),
      this.syncBrandingToFirestore(this.branding)
    ]);
    return { ...this.branding };
  }

  async resetLogo(): Promise<CompanyBranding> {
    this.branding.logoUrl = null;
    this.branding.updatedAt = new Date().toISOString();
    this.persistToDisk();
    await Promise.all([
      this.syncBrandingToSupabase(this.branding),
      this.syncBrandingToFirestore(this.branding)
    ]);
    return { ...this.branding };
  }

  // ==========================================
  // EMAIL NOTIFICATION SETTINGS & AUDIT LOGS
  // ==========================================
  getEmailNotificationSettings(): EmailNotificationSettings {
    return { ...this.emailNotificationSettings };
  }

  async updateEmailNotificationSettings(patch: Partial<EmailNotificationSettings>): Promise<EmailNotificationSettings> {
    this.emailNotificationSettings = {
      ...this.emailNotificationSettings,
      admin: patch.admin !== undefined ? Boolean(patch.admin) : this.emailNotificationSettings.admin,
      customer: patch.customer !== undefined ? Boolean(patch.customer) : this.emailNotificationSettings.customer,
      driver: patch.driver !== undefined ? Boolean(patch.driver) : this.emailNotificationSettings.driver,
      affiliate: patch.affiliate !== undefined ? Boolean(patch.affiliate) : this.emailNotificationSettings.affiliate,
      updatedAt: new Date().toISOString()
    };
    this.persistToDisk();
    await Promise.all([
      this.syncEmailSettingsToSupabase(this.emailNotificationSettings),
      this.syncEmailSettingsToFirestore(this.emailNotificationSettings)
    ]);
    return { ...this.emailNotificationSettings };
  }

  getEmailLogs(limit: number = 100): EmailLogEntry[] {
    return this.emailLogs.slice(-limit).reverse();
  }

  addEmailLog(log: Omit<EmailLogEntry, 'id' | 'timestamp'>): EmailLogEntry {
    const entry: EmailLogEntry = {
      id: `elog_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...log
    };
    this.emailLogs.push(entry);
    if (this.emailLogs.length > 500) {
      this.emailLogs = this.emailLogs.slice(-500);
    }
    this.persistToDisk();
    Promise.all([
      this.syncEmailLogToSupabase(entry),
      this.syncEmailLogToFirestore(entry)
    ]).catch(() => {});
    return entry;
  }

  // Get Diagnostics & Persistence Status
  async getDatabaseStatus(): Promise<{
    supabaseActive: boolean;
    supabaseConfigured: boolean;
    supabaseError?: string;
    cloudFirestoreActive: boolean;
    projectId?: string;
    databaseId?: string;
    ridesCount: number;
    driversCount: number;
    activeTokensCount: number;
    lastSupabaseSync: string | null;
    lastFirestoreSync: string | null;
    brandingConfigured: boolean;
    hasCustomLogo: boolean;
  }> {
    const firestoreConn = await verifyFirestoreConnection();
    const supabaseConn = await verifySupabaseConnection();

    return {
      supabaseActive: supabaseConn.connected,
      supabaseConfigured: isSupabaseConfigured(),
      supabaseError: supabaseConn.error,
      cloudFirestoreActive: firestoreConn.connected,
      projectId: firestoreConn.projectId,
      databaseId: firestoreConn.databaseId,
      ridesCount: this.rides.size,
      driversCount: this.drivers.size,
      activeTokensCount: this.tokens.size,
      lastSupabaseSync: this.lastSupabaseSync,
      lastFirestoreSync: this.lastFirestoreSync,
      brandingConfigured: Boolean(this.branding.companyName),
      hasCustomLogo: Boolean(this.branding.logoUrl)
    };
  }

  // Hydrate / Sync from Persistent Client Backup
  async hydrateFromClient(payload: {
    rides?: Ride[];
    drivers?: Driver[];
    branding?: CompanyBranding;
  }): Promise<{ restoredRides: number; serverRides: Ride[]; branding: CompanyBranding }> {
    let restoredCount = 0;

    // 1. Merge Rides
    if (Array.isArray(payload.rides)) {
      for (const r of payload.rides) {
        if (r && r.id && r.reservationId) {
          const existing = this.rides.get(r.id);
          if (!existing) {
            this.ensureRideEvents(r);
            this.rides.set(r.id, r);
            await Promise.all([
              this.syncRideToSupabase(r),
              this.syncRideToFirestore(r)
            ]);
            restoredCount++;
            console.log(`[Ride-Diagnostics][Database] Restored missing ride from client vault: #${r.reservationId} (ID: ${r.id})`);
          } else {
            const existingTime = new Date(existing.updatedAt || existing.createdAt).getTime() || 0;
            const payloadTime = new Date(r.updatedAt || r.createdAt).getTime() || 0;
            const existingRank = this.statusProgressRank(existing.currentStatus);
            const payloadRank = this.statusProgressRank(r.currentStatus);

            const mergedEvents = this.mergeEventLists(existing.events, r.events);
            const gainedEvents = mergedEvents.length > (existing.events || []).length;
            const statusAdvanced = payloadRank > existingRank;

            if (gainedEvents || statusAdvanced || payloadTime > existingTime) {
              const usePayloadScalars = statusAdvanced || (payloadRank === existingRank && payloadTime > existingTime);
              const merged: Ride = {
                ...(usePayloadScalars ? existing : r),
                ...(usePayloadScalars ? r : existing),
                currentStatus: statusAdvanced ? r.currentStatus : existing.currentStatus,
                completedAt: existing.completedAt || r.completedAt,
                updatedAt: payloadTime > existingTime ? r.updatedAt : existing.updatedAt,
                events: mergedEvents
              };
              this.ensureRideEvents(merged);
              this.rides.set(r.id, merged);
              await Promise.all([
                this.syncRideToSupabase(merged),
                this.syncRideToFirestore(merged)
              ]);
            }
          }

          if (r.tokens) {
            if (r.tokens.driverToken) {
              this.tokens.set(r.tokens.driverToken, {
                token: r.tokens.driverToken,
                rideId: r.id,
                type: 'driver',
                createdAt: r.createdAt
              });
            }
            if (r.tokens.passengerToken) {
              this.tokens.set(r.tokens.passengerToken, {
                token: r.tokens.passengerToken,
                rideId: r.id,
                type: 'passenger',
                createdAt: r.createdAt
              });
            }
            if (r.tokens.adminToken) {
              this.tokens.set(r.tokens.adminToken, {
                token: r.tokens.adminToken,
                rideId: r.id,
                type: 'admin',
                createdAt: r.createdAt
              });
            }
          }

          if (Array.isArray(r.events)) {
            for (const evt of r.events) {
              if (evt && evt.id && !this.events.has(evt.id)) {
                this.events.set(evt.id, evt);
              }
            }
          }
        }
      }
    }

    // 2. Merge Drivers
    if (Array.isArray(payload.drivers)) {
      for (const d of payload.drivers) {
        if (d && d.id && d.name) {
          if (!this.drivers.has(d.id)) {
            this.drivers.set(d.id, d);
            await Promise.all([
              this.syncDriverToSupabase(d),
              this.syncDriverToFirestore(d)
            ]);
          }
        }
      }
    }

    // 3. Merge Branding if client has custom logo and server doesn't
    if (payload.branding) {
      if (payload.branding.logoUrl && !this.branding.logoUrl) {
        this.branding.logoUrl = payload.branding.logoUrl;
      }
      if (payload.branding.companyName && payload.branding.companyName !== '95 Star Tracking') {
        this.branding.companyName = payload.branding.companyName;
      }
      if (payload.branding.tagline) {
        this.branding.tagline = payload.branding.tagline;
      }
      this.branding.updatedAt = new Date().toISOString();
      await Promise.all([
        this.syncBrandingToSupabase(this.branding),
        this.syncBrandingToFirestore(this.branding)
      ]);
    }

    this.persistToDisk();
    console.log(`[Ride-Diagnostics][Database] hydrateFromClient complete: restored ${restoredCount} rides. Total server rides: ${this.rides.size}`);

    return {
      restoredRides: restoredCount,
      serverRides: this.getRides(),
      branding: this.getBranding()
    };
  }
}

export const db = new RideDatabase();
