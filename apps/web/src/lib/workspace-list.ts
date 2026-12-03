import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/** The person's workspaces (['workspaces'], the same key the root page and the switcher share, so react-query makes one call). */
export function useWorkspaceList() {
  return useQuery({
    queryKey: ['workspaces'],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces');
      if (error) throw error;
      return data as unknown as Array<{ id: string; name: string }>;
    },
  });
}
