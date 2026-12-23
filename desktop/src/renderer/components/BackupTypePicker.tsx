import { Button } from './ui';
import { BackupLogo } from './BackupLogo';
import { backupTypeOffered } from './backup-availability';

/** Shown when "Keep a second copy" is on with nothing connected. Each button checks
 *  backupTypeOffered (no Drive on a phone, no iCloud on phone or Linux). */
export function BackupTypePicker({ onPick }: { onPick: (type: 'drive' | 'icloud') => void }) {
  const drive = backupTypeOffered('drive');
  const icloud = backupTypeOffered('icloud');
  if (!drive && !icloud) return null;
  return (
    <div className="flex gap-2">
      {drive && (
        <Button variant="secondary" onClick={() => onPick('drive')} className="flex-1">
          <BackupLogo type="drive" size={14} />
          Google Drive
        </Button>
      )}
      {icloud && (
        <Button variant="secondary" onClick={() => onPick('icloud')} className="flex-1">
          <BackupLogo type="icloud" size={14} />
          iCloud
        </Button>
      )}
    </div>
  );
}
