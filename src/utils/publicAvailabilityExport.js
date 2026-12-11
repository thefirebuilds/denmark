const API_BASE = import.meta.env.VITE_API_BASE_URL || "";

export async function pushPublicAvailabilityExport() {
  const response = await fetch(`${API_BASE}/api/settings/public-availability-export/push`, {
    method: "POST",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const { status, bodyPreview } = data.details || {};
    const details = status ? ` (${status}${bodyPreview ? `: ${bodyPreview}` : ""})` : "";
    throw new Error(`${data.error || "Failed to push website availability"}${details}`);
  }
  return data;
}
