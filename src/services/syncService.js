import { getSupabase } from './supabaseClient';

/**
 * Sync service for managing data synchronization with Supabase
 *
 * Database Schema (to be created in Supabase):
 *
 * CREATE TABLE user_data (
 *   id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 *   user_id TEXT UNIQUE NOT NULL,
 *   wardrobe_categories JSONB,
 *   wardrobe_data JSONB,
 *   wardrobe_wishlist JSONB,
 *   wardrobe_brand_urls JSONB,
 *   wardrobe_wishlist_urls JSONB,
 *   wardrobe_image_urls JSONB,
 *   wardrobe_item_notes JSONB,
 *   fit_cards JSONB,
 *   grooming_data JSONB,
 *   blueprint_data JSONB,
 *   daily_reflection JSONB,
 *   weekly_tracker JSONB,
 *   weight_data JSONB,
 *   food_data JSONB,
 *   media_data JSONB,
 *   todo_notes JSONB,
 *   network_data JSONB,
 *   updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
 * );
 *
 * CREATE INDEX idx_user_data_user_id ON user_data(user_id);
 *
 * -- Enable Row Level Security
 * ALTER TABLE user_data ENABLE ROW LEVEL SECURITY;
 *
 * -- Create policy to allow all operations (since we're using user_id as identifier)
 * CREATE POLICY "Allow all operations" ON user_data FOR ALL USING (true);
 */

// Maps Supabase column -> localStorage key
const COLUMN_TO_STORAGE_KEY = {
  wardrobe_categories: 'wardrobe_categories',
  wardrobe_data: 'wardrobe_data',
  wardrobe_wishlist: 'wardrobe_wishlist',
  wardrobe_brand_urls: 'wardrobe_brand_urls',
  wardrobe_wishlist_urls: 'wardrobe_wishlist_urls',
  wardrobe_image_urls: 'wardrobe_image_urls',
  wardrobe_item_notes: 'wardrobe_item_notes',
  fit_cards: 'fitCards',
  grooming_data: 'groomingData',
  blueprint_data: 'blueprintData',
  daily_reflection: 'dailyReflection',
  weekly_tracker: 'weeklyTracker',
  weight_data: 'weightData',
  food_data: 'foodData',
  media_data: 'mediaData',
  todo_notes: 'todo_notes',
  network_data: 'networkData',
};

// Set while local edits haven't reached Supabase yet. Persisted so a reload
// doesn't let a stale remote copy overwrite unsynced local edits.
const PENDING_KEY = 'sync_pending';

// PostgREST error when a payload references a column the table doesn't have
const MISSING_COLUMN_RE = /Could not find the '([^']+)' column/;

class SyncService {
  constructor() {
    this.syncInProgress = false;
    this.lastSyncTime = null;
    this.missingColumns = new Set();
  }

  markPending() {
    localStorage.setItem(PENDING_KEY, '1');
  }

  hasPendingChanges() {
    return localStorage.getItem(PENDING_KEY) === '1';
  }

  clearPending() {
    localStorage.removeItem(PENDING_KEY);
  }

  /**
   * Columns the app expects but the Supabase table lacks (run database_migration.sql to add them)
   */
  getMissingColumns() {
    return [...this.missingColumns];
  }

  /**
   * Helper to check if data is "empty" (null, undefined, or object/array with no meaningful content)
   */
  isEmptyData(value) {
    if (!value) return true;
    if (typeof value === 'object') {
      if (Array.isArray(value)) {
        return value.length === 0;
      }
      // Check if object has any non-empty values
      return Object.values(value).every(v => {
        if (!v) return true;
        if (typeof v === 'string') return v.trim() === '';
        if (typeof v === 'object') return this.isEmptyData(v);
        return false;
      });
    }
    if (typeof value === 'string') return value.trim() === '';
    return false;
  }

  /**
   * Helper to update localStorage only if data has changed
   * Returns true if data was updated, false otherwise
   */
  updateLocalStorageIfChanged(key, newValue) {
    if (!newValue) return false;

    const currentData = localStorage.getItem(key);
    const newData = JSON.stringify(newValue);

    // If data is the same, no update needed
    if (currentData !== newData) {
      // Extra protection: don't overwrite non-empty local data with empty remote data
      if (currentData) {
        try {
          const currentObj = JSON.parse(currentData);
          const isCurrentEmpty = this.isEmptyData(currentObj);
          const isNewEmpty = this.isEmptyData(newValue);

          // If local has content but remote is empty, keep local data
          if (!isCurrentEmpty && isNewEmpty) {
            console.log(`🛡️ Protecting local data for ${key} - remote data is empty`);
            return false;
          }
        } catch (e) {
          // If parsing fails, proceed with update
          console.warn(`Failed to parse local data for ${key}:`, e);
        }
      }

      localStorage.setItem(key, newData);
      return true;
    }
    return false;
  }

  /**
   * Upload all local data to Supabase
   */
  async uploadData(userId) {
    if (!userId) {
      throw new Error('User ID is required for syncing');
    }

    const supabase = getSupabase();
    if (!supabase) {
      throw new Error('Supabase client not initialized');
    }

    this.syncInProgress = true;

    try {
      // Gather all data from localStorage
      const data = { user_id: userId, updated_at: new Date().toISOString() };
      for (const [column, key] of Object.entries(COLUMN_TO_STORAGE_KEY)) {
        if (this.missingColumns.has(column)) continue;
        data[column] = JSON.parse(localStorage.getItem(key) || 'null');
      }

      // Upsert data (insert or update if exists). If the table is missing a
      // column, drop it and retry so one missing column doesn't block all sync.
      for (;;) {
        const { error } = await supabase
          .from('user_data')
          .upsert(data, { onConflict: 'user_id' });

        if (!error) break;

        const missing = error.message?.match(MISSING_COLUMN_RE)?.[1];
        if (!missing || !(missing in data) || missing === 'user_id') {
          throw error;
        }
        console.error(`⚠️ Supabase table is missing column "${missing}" - run database_migration.sql. Syncing everything else.`);
        this.missingColumns.add(missing);
        delete data[missing];
      }

      this.clearPending();
      this.lastSyncTime = new Date();
      console.log('✅ Data uploaded successfully');
      return { success: true };

    } catch (error) {
      this.markPending();
      console.error('❌ Upload failed:', error);
      throw error;
    } finally {
      this.syncInProgress = false;
    }
  }

  /**
   * Download data from Supabase and merge with local data
   */
  async downloadData(userId) {
    if (!userId) {
      throw new Error('User ID is required for syncing');
    }

    const supabase = getSupabase();
    if (!supabase) {
      throw new Error('Supabase client not initialized');
    }

    // Push unsynced local edits first; if that fails, don't let the (stale)
    // remote copy overwrite them.
    if (this.hasPendingChanges()) {
      try {
        await this.uploadData(userId);
      } catch {
        console.warn('Skipping download: local changes not yet uploaded');
        return { success: true, hasChanges: false, pending: true };
      }
    }

    this.syncInProgress = true;

    try {
      const { data, error } = await supabase
        .from('user_data')
        .select('*')
        .eq('user_id', userId)
        .single();

      if (error) {
        if (error.code === 'PGRST116') {
          // No data found, this is the first sync
          console.log('No remote data found, will upload local data');
          return { success: true, firstSync: true };
        }
        throw error;
      }

      if (data) {
        // Track if any data actually changed
        let hasChanges = false;

        // Update localStorage with remote data using helper
        for (const [column, key] of Object.entries(COLUMN_TO_STORAGE_KEY)) {
          hasChanges = this.updateLocalStorageIfChanged(key, data[column]) || hasChanges;
        }

        this.lastSyncTime = new Date();
        console.log('✅ Data downloaded successfully', hasChanges ? '(changes detected)' : '(no changes)');
        return { success: true, hasChanges };
      }

      return { success: true };

    } catch (error) {
      console.error('❌ Download failed:', error);
      throw error;
    } finally {
      this.syncInProgress = false;
    }
  }

  /**
   * Perform a full sync (download then upload to ensure consistency)
   */
  async fullSync(userId) {
    try {
      // First download to get latest data
      const downloadResult = await this.downloadData(userId);

      // If it's the first sync or download succeeded, upload current data
      if (downloadResult.firstSync || downloadResult.success) {
        await this.uploadData(userId);
      }

      return { success: true, hasChanges: downloadResult.hasChanges };
    } catch (error) {
      console.error('❌ Full sync failed:', error);
      throw error;
    }
  }

  /**
   * Check if sync is currently in progress
   */
  isSyncing() {
    return this.syncInProgress;
  }

  /**
   * Get the last sync time
   */
  getLastSyncTime() {
    return this.lastSyncTime;
  }
}

export const syncService = new SyncService();
