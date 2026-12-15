'use client';

import { useState } from 'react';
import { Dialog } from '@/components/ui/Dialog';
import { Drawer } from '@/components/ui/Drawer';
import { Button } from '@/components/ui/button';

export default function OverlayProbe() {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [clicks, setClicks] = useState({ dialog: 0, drawer: 0 });

  return (
    <div className="p-8" id="probe">
      <h1 className="mb-4 text-xl font-semibold">Overlay probe</h1>
      <div className="flex gap-3">
        <Button id="open-dialog" onClick={() => setDialogOpen(true)}>
          Open dialog
        </Button>
        <Button id="open-drawer" onClick={() => setDrawerOpen(true)}>
          Open drawer
        </Button>
      </div>
      <p id="dialog-closes">dialog closes: {clicks.dialog}</p>
      <p id="drawer-closes">drawer closes: {clicks.drawer}</p>

      <Dialog
        open={dialogOpen}
        onClose={() => {
          setDialogOpen(false);
          setClicks((prev) => ({ ...prev, dialog: prev.dialog + 1 }));
        }}
        title="Probe dialog"
        description="Esc / X / scrim 都应关闭"
        footer={
          <Button onClick={() => setDialogOpen(false)}>Footer action</Button>
        }
      >
        <p id="dialog-body">Dialog body content</p>
        <input id="dialog-input" className="mt-3 rounded border px-2 py-1" />
      </Dialog>

      <Drawer
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false);
          setClicks((prev) => ({ ...prev, drawer: prev.drawer + 1 }));
        }}
        title="Probe drawer"
        subtitle="Esc / X / scrim 都应关闭"
      >
        <p id="drawer-body">Drawer body content</p>
      </Drawer>
    </div>
  );
}
