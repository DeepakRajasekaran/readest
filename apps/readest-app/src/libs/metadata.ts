import { MetadataService } from '@/services/metadata/service';
import { MetadataResult, SearchRequest } from '@/services/metadata/types';
import { getAPIBaseUrl } from '@/services/environment';
import { isSupabaseConfigured } from '@/utils/accountServer';
import { fetchWithAuth } from '@/utils/fetch';

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  timestamp: string;
  responseTime?: number;
}

const API_ENDPOINT = getAPIBaseUrl() + '/metadata/search';

export const searchMetadata = async (request: SearchRequest): Promise<MetadataResult[]> => {
  // The server is there for accounts; Open Library answers anyone.
  if (!isSupabaseConfigured) return new MetadataService().search(request);

  const response = await fetchWithAuth(API_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(request),
  });

  const result: ApiResponse<MetadataResult[]> = await response.json();

  if (!result.success) {
    throw new Error(result.error || 'Search failed');
  }

  return result.data || [];
};
