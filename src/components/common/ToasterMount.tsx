import { memo, useEffect, useMemo } from 'react';
import { Toaster } from '@/components/ds/toaster';
import { useToastStore } from '@/stores/toastStore';

// The app's notification list. No props and store selectors, so it renders only when the
// notifications or the number of places change, not with the page around it. The store keeps
// every notification; the ones on screen are the newest, as many as there are places. Once they
// are drawn, the store hears which ones are on screen.
export default memo(function ToasterMount() {
  const toasts = useToastStore((s) => s.toasts);
  const places = useToastStore((s) => s.places);
  const removeToast = useToastStore((s) => s.removeToast);
  const displayed = useToastStore((s) => s.displayed);
  const shown = useMemo(() => toasts.slice(-places), [toasts, places]);
  useEffect(() => { displayed(shown.map((toast) => toast.id)); }, [shown, displayed]);
  return <Toaster toasts={shown} onDismiss={removeToast} />;
});
