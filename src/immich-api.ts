export interface ImmichConfig {
  apiKey: string;
}

export interface Album {
  id: string;
  albumName: string;
  assetCount: number;
  albumThumbnailAssetId: string | null;
}

export interface ExifInfo {
  dateTimeOriginal: string | null;
  make: string | null;
  model: string | null;
  latitude: number | null;
  longitude: number | null;
  // Immich serializes dateTimeOriginal as a UTC instant; the real zone lives here
  // (IANA name like "Europe/Berlin" or an offset like "UTC+2"/"+02:00").
  timeZone: string | null;
  // Free-text description; we persist the "timezone verified" marker here so it
  // syncs across devices via Immich.
  description: string | null;
}

export interface Asset {
  id: string;
  originalFileName: string;
  exifInfo: ExifInfo | null;
  thumbhash: string | null;
  type: string;
  // Precomputed local wall-clock time (the time as Immich displays it).
  localDateTime: string | null;
}

export class ImmichApi {
  private apiKey: string;

  constructor(config: ImmichConfig) {
    this.apiKey = config.apiKey;
  }

  private async request<T>(path: string, options?: RequestInit): Promise<T> {
    const res = await fetch(`/api${path}`, {
      ...options,
      headers: {
        'x-api-key': this.apiKey,
        'Content-Type': 'application/json',
        ...options?.headers,
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Immich API error ${res.status}: ${text}`);
    }
    return res.json();
  }

  async ping(): Promise<boolean> {
    try {
      await this.request('/server/ping');
      return true;
    } catch {
      return false;
    }
  }

  async getAlbums(): Promise<Album[]> {
    return this.request('/albums');
  }

  async getAlbumAssets(albumId: string): Promise<Asset[]> {
    // Immich v3 no longer embeds the `assets` array in GET /albums/{id}, so we
    // enumerate an album's assets via metadata search (paginated) instead.
    const assets: Asset[] = [];
    let page = 1;
    for (;;) {
      const res = await this.request<{
        assets: { items: Asset[]; nextPage: string | null };
      }>('/search/metadata', {
        method: 'POST',
        // withExif: metadata search omits exifInfo (dateTimeOriginal, timeZone,
        // GPS) unless asked; without it every asset renders as "No date".
        body: JSON.stringify({ albumIds: [albumId], page, size: 250, withExif: true }),
      });
      assets.push(...res.assets.items);
      if (!res.assets.nextPage) return assets;
      page += 1;
    }
  }

  async getThumbnailUrl(assetId: string): Promise<string> {
    const res = await fetch(`/api/assets/${assetId}/thumbnail`, {
      headers: { 'x-api-key': this.apiKey },
    });
    if (!res.ok) throw new Error(`Thumbnail fetch failed: ${res.status}`);
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  }

  async updateAssetTimestamp(assetId: string, dateTimeOriginal: string): Promise<void> {
    await this.request(`/assets/${assetId}`, {
      method: 'PATCH',
      body: JSON.stringify({ dateTimeOriginal }),
    });
  }

  async updateAssetDescription(assetId: string, description: string): Promise<void> {
    await this.request(`/assets/${assetId}`, {
      method: 'PATCH',
      body: JSON.stringify({ description }),
    });
  }
}
