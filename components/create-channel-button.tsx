"use client";

import { useState } from "react";
import { PlusIcon } from "lucide-react";

import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import CreateChannelForm from "./create-channel-form";

// `ownerId` preselects a group as the new channel's owner; pass it wherever the
// button sits in a group's context.
export default function CreateChannelButton({ ownerId }: { ownerId?: string } = {}) {
  const [open, setOpen] = useState(false);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="secondary">
          <PlusIcon />
          Create channel
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create channel</DialogTitle>
          <DialogDescription>Start stashing your web.</DialogDescription>
        </DialogHeader>
        {/* Navigates to the new channel on success, which unmounts this modal. */}
        <CreateChannelForm defaultOwnerId={ownerId} />
      </DialogContent>
    </Dialog>
  );
}
