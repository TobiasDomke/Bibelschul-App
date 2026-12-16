import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";

export type Confirmation = {
  title: string;
  body: string;
  action: () => unknown;
};
/** One question at a time: shows [value] until it is confirmed or closed. */
export default function ConfirmDialog({
  value,
  cancel,
  onClose,
}: {
  value: Confirmation | null;
  cancel: string;
  onClose: () => void;
}) {
  return (
    <AlertDialog open={!!value} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{value?.title}</AlertDialogTitle>
          <AlertDialogDescription>{value?.body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{cancel}</AlertDialogCancel>
          <AlertDialogAction onClick={() => void value?.action()}>
            {value?.title}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
