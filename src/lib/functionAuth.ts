import { supabase } from "@/integrations/supabase/client";

// The backend functions only accept a signed-in user's token, not the publishable key.
export async function getFunctionAuthHeader(): Promise<string> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Sign in required");
  return `Bearer ${session.access_token}`;
}
