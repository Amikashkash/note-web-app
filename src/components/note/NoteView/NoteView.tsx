/**
 * הצגת פתק מלא במודאל, עם עריכה ישירה (inline)
 *
 * שמירה: העריכה משתמשת ב-debounce. בגרסה קודמת כל הקשה על מקש יצרה
 * כתיבה נפרדת ל-Firestore - כלומר משפט אחד היה עולה עשרות כתיבות,
 * ומרוץ מול המאזין בזמן אמת. כעת השינויים נצברים ונשמרים פעם אחת
 * אחרי הפסקה בהקלדה, ובכל מקרה בסגירת המודאל.
 *
 * דריסה (C-1): הטיוטה, השמירה וההאזנה לשינויים מרחוק ב-`useNoteSync`.
 * שינוי שהגיע מבחוץ מאומץ, ממוזג, או מוביל לבחירה של המשתמש - אף פעם
 * לא נדרס בשקט.
 */

import { useState } from 'react';
import { Archive, Eye, FolderInput, History, LogOut, Pin, Share2, Sparkles, Users, X } from 'lucide-react';
import { Note } from '@/types/note';
import { Modal } from '@/components/common/Modal';
import { Button } from '@/components/common/Button';
import { Input } from '@/components/common/Input';
import { EnhancedTextarea } from '@/components/common/EnhancedTextarea';
import { FormattedText } from '@/components/common/FormattedText';
import { AccountingTemplate } from '@/components/note/templates/AccountingTemplate';
import { ChecklistTemplate } from '@/components/note/templates/ChecklistTemplate';
import { RecipeTemplate } from '@/components/note/templates/RecipeTemplate';
import { ShoppingTemplate } from '@/components/note/templates/ShoppingTemplate';
import { WorkPlanTemplate } from '@/components/note/templates/WorkPlanTemplate';
import { ShareManagement } from '@/components/common/ShareManagement';
import { NoteHistory } from '@/components/note/NoteHistory/NoteHistory';
import type { NoteVersion } from '@/types/version';
import { shareViaWhatsApp, shareViaEmail, copyToClipboard, shareViaNative } from '@/utils/share';
import { useAuthStore } from '@/store/authStore';
import { useNoteSync } from '@/hooks/useNoteSync';
import { SaveStatusLine } from '@/components/note/SaveStatusLine/SaveStatusLine';
import { NoteLinks } from '@/components/note/NoteLinks/NoteLinks';
import { useNotePresence } from '@/hooks/useNotePresence';
import { presenceMessage } from '@/utils/presence';
import { LENGTH_LIMITS } from '@/utils/constants';
import { DiscardedTextPanel, NoteConflictPanel } from './NoteConflict';
import { getTemplateLabel, getTemplateMeta } from '@/utils/templates';
import * as noteAPI from '@/services/api/notes';
import { getErrorMessage } from '@/utils/errors';
import { ClaudeAccessChip } from '@/components/note/ClaudeAccessChip/ClaudeAccessChip';
import { NoteTips } from '@/components/note/NoteTips/NoteTips';

interface NoteViewProps {
  note: Note;
  onClose: () => void;
  /** ארכוב - רק לבעלים. מי שאינו בעלים מקבל "הסר אותי" במקומו */
  onDelete?: (noteId: string) => void;
  onTogglePin?: (noteId: string, isPinned: boolean) => void;
  onMoveToCategory?: (noteId: string, newCategoryId: string) => void;
  categories?: Array<{ id: string; name: string; icon: string; isSensitive?: boolean; isReadOnly?: boolean }>;
}

/**
 * עורך אחד לכל פתק (v1.44.5): `key` לפי המזהה. פתק אחר שנפתח באותו מקום
 * (קישור לפתק מתוך פתק) מפרק את העורך הקודם, והפירוק שומר מיד את מה
 * שעוד ממתין, לפתק שבו נכתב (`useDebouncedPatch`). בלי זה אותו עורך
 * המשיך עם הפתק החדש, ושמירה ממתינה יכלה להיכתב אליו או להיעלם.
 */
export const NoteView: React.FC<NoteViewProps> = (props) => <NoteEditor key={props.note.id} {...props} />;

const NoteEditor: React.FC<NoteViewProps> = ({
  note,
  onClose,
  onDelete,
  onTogglePin,
  onMoveToCategory,
  categories = [],
}) => {
  const user = useAuthStore((state) => state.user);
  const TemplateIcon = getTemplateMeta(note.templateType).Icon;
  const [showShareMenu, setShowShareMenu] = useState(false);
  const [showShareManagement, setShowShareManagement] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showMoveMenu, setShowMoveMenu] = useState(false);
  const [copySuccess, setCopySuccess] = useState(false);
  const editor = useNoteSync(note);
  const { title, content, conflict } = editor;
  // "פתוח גם במקום אחר": נוחות בלבד. ההגנה מדריסה היא ב-useNoteSync
  const presence = useNotePresence(note.id);
  const openElsewhere = presence.myUid ? presenceMessage(presence.others, presence.myUid) : null;

  // אין מצב עריכה (v1.39.0): כל פתק נפתח מוכן לעריכה, בכל תבנית. כל שינוי
  // עובר דרך `useNoteSync` (שמירה אוטומטית, revision, מיזוג, journal, שורת המצב).
  // לצפייה בלבד רק כשאי אפשר לשמור: בזמן התנגשות (העורך מציג את הטקסט של
  // המשתמש, קפוא, עד שיבחר), וכשהגרסה ישנה מדי (`minClientVersion`) - הטקסט
  // נשאר גלוי ואפשר להעתיק. (שיתוף בלי הרשאת עריכה לא קיים: כל נמען יכול לערוך)
  // וכשהפתק כבר לא זמין (v1.44.6): השיתוף הוסר או שהפתק נמחק בזמן שהוא פתוח
  const frozen = Boolean(conflict) || editor.writesBlocked || editor.gone;

  const isOwner = user !== null && note.userId === user.uid;
  const isShared = note.sharedWith.length > 0;

  // כל עריכה מסמנת "מקליד עכשיו" (מוגבל ל-15 שניות): רק הוא חוסם את Claude
  const handleTitleChange = (newTitle: string) => {
    presence.typed();
    editor.edit({ title: newTitle.slice(0, LENGTH_LIMITS.NOTE_TITLE) });
  };

  const handleContentChange = (newContent: string) => {
    presence.typed();
    editor.edit({ content: newContent });
  };

  /**
   * המרת הפתק לטקסט חופשי, כשהתוכן לא תואם לתבנית שלו.
   * התוכן לא משתנה - רק האופן שבו מציגים אותו. נשלח מיד ולא בהשהיה,
   * יחד עם כל שינוי שעוד ממתין.
   */
  const handleConvertToText = () => {
    presence.typed();
    editor.edit({ templateType: 'plain' });
    editor.flush();
  };

  /**
   * פתיחת ההיסטוריה שומרת קודם את מה שממתין, כדי שהעריכה האחרונה תיכלל
   * בגרסאות ולא תדרוס שחזור שייעשה מתוך החלון.
   */
  const handleOpenHistory = () => {
    editor.flush();
    setShowHistory(true);
  };

  /**
   * אחרי שחזור, הטיוטה המקומית מתחלפת בתוכן המשוחזר. בלי זה העריכה
   * הבאה הייתה שולחת את הטיוטה הישנה - ומבטלת את השחזור בשקט.
   */
  const handleRestored = (_version: NoteVersion) => {
    editor.onRestored();
  };

  /** סוגר את המודאל אחרי ששמר שינוי שממתין */
  const handleClose = () => {
    editor.flush();
    onClose();
  };

  const handleDelete = () => {
    if (
      window.confirm(
        'האם אתה בטוח שברצונך להעביר פתק זה לארכיון?\n\nתוכל לשחזר אותו מהארכיון במידת הצורך.'
      )
    ) {
      editor.cancel();
      onDelete?.(note.id);
      onClose();
    }
  };

  /**
   * נמען שמסיר את עצמו מהשיתוף. מחליף את "מחק" אצל מי שאינו בעלים:
   * מחיקה (ארכוב) של פתק של מישהו אחר היא לא ההחלטה שלו.
   */
  const handleLeave = async () => {
    if (
      !window.confirm(
        `להסיר אותך מהשיתוף של "${note.title || 'ללא כותרת'}"?

הפתק יפסיק להופיע אצלך. הבעלים יוכל לשתף אותו איתך שוב.`
      )
    ) {
      return;
    }

    editor.cancel();
    try {
      await noteAPI.leaveSharedNote(note.id);
      onClose();
    } catch (error) {
      window.alert(getErrorMessage(error));
    }
  };

  const handleShare = async () => {
    const sharedNatively = await shareViaNative(note);
    if (!sharedNatively) {
      setShowShareMenu((previous) => !previous);
    }
  };

  const handleCopy = async () => {
    if (await copyToClipboard(note)) {
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 2000);
    }
  };

  const noteCategory = categories.find((category) => category.id === note.categoryId);

  /** הקטגוריה של הפתק רגישה - ואז הפתק מוסתר מ-Claude גם בלי דגל משלו */
  const categoryIsSensitive = noteCategory?.isSensitive === true;

  /**
   * הגישה של Claude (C6, קריאה בלבד): רק לבעלים - ה-rules דוחים את שני
   * הדגלים משותף. כתיבה אחת לשניהם, ולא יוצרת גרסה בהיסטוריה (לא תוכן).
   */
  const handleClaudeAccess = async (flags: { isSensitive: boolean; isReadOnly: boolean }) => {
    editor.flush();
    try {
      await noteAPI.setNoteClaudeFlags(note.id, flags);
    } catch (error) {
      window.alert(getErrorMessage(error));
    }
  };

  /**
   * סטטוס לסעיפים בתכנית עבודה (v1.44.0): שדה של הפתק, כמו הצמדה - לא תוכן,
   * ולכן לא עובר דרך העורך ולא נכנס להיסטוריה. כל מי שעורך את הפתק יכול.
   */
  const handleToggleWorkplanStatus = async (enabled: boolean) => {
    try {
      await noteAPI.updateNote(note.id, { workplanStatus: enabled });
    } catch (error) {
      window.alert(getErrorMessage(error));
    }
  };

  const handleMoveToCategory = (newCategoryId: string) => {
    if (!onMoveToCategory || newCategoryId === note.categoryId) return;

    // הרגישות נגזרת מהקטגוריה: העברה לקטגוריה רגילה חושפת את הפתק
    // ל-Claude, אלא אם יש לו דגל משלו (§12.1 בסקירה)
    const target = categories.find((category) => category.id === newCategoryId);
    if (
      categoryIsSensitive &&
      !note.isSensitive &&
      !target?.isSensitive &&
      !window.confirm(
        'הפתק עובר מקטגוריה רגישה לקטגוריה רגילה, ויהיה גלוי ל-Claude.\n\nכדי שיישאר מוסתר, סמנו אותו כרגיש לפני ההעברה. להמשיך בכל זאת?'
      )
    ) {
      return;
    }

    editor.flush();
    onMoveToCategory(note.id, newCategoryId);
    setShowMoveMenu(false);
    onClose();
  };

  const renderContent = () => {
    switch (note.templateType) {
      case 'accounting':
        return (
          <AccountingTemplate
            value={content}
            onChange={handleContentChange}
            readOnly={frozen}
            onConvertToText={handleConvertToText}
            hints={false}
          />
        );
      case 'checklist':
        return (
          <ChecklistTemplate
            value={content}
            onChange={handleContentChange}
            readOnly={frozen}
            onConvertToText={handleConvertToText}
          />
        );
      case 'recipe':
        return (
          <RecipeTemplate
            value={content}
            onChange={handleContentChange}
            readOnly={frozen}
            onConvertToText={handleConvertToText}
          />
        );
      case 'shopping':
        return (
          <ShoppingTemplate
            value={content}
            onChange={handleContentChange}
            readOnly={frozen}
            onConvertToText={handleConvertToText}
          />
        );
      case 'workplan':
        return (
          <WorkPlanTemplate
            value={content}
            onChange={handleContentChange}
            readOnly={frozen}
            onConvertToText={handleConvertToText}
            hints={false}
            statusEnabled={note.workplanStatus === true}
            onToggleStatus={handleToggleWorkplanStatus}
          />
        );
      default:
        return frozen ? (
          <FormattedText
            content={content}
            className="p-4 bg-raised-light dark:bg-raised-dark rounded-lg min-h-[200px]"
          />
        ) : (
          <>
            <EnhancedTextarea
              value={content}
              onChange={handleContentChange}
              placeholder="הזן תוכן..."
              rows={8}
              className="min-h-[200px]"
              hints={false}
            />
            <NoteLinks text={content} />
          </>
        );
    }
  };

  return (
    <Modal onClose={handleClose}>
      <div className="max-h-[80vh] overflow-y-auto">
        {/* פס עליון דביק (v1.39.0): שורת המצב והסגירה תמיד על המסך, גם
            כשגוללים לתחתית פתק ארוך. דביק בתוך אזור הגלילה של הפתק, ולכן
            לא תופס מקום נוסף בראש המסך מעבר לשורה אחת. `end` ולא `right`:
            בעברית הסגירה שייכת לקצה שבו השורה נגמרת. */}
        <div className="sticky top-0 z-20 -mx-1 px-1 py-1.5 flex items-center justify-between gap-2 bg-surface-light/95 dark:bg-surface-dark/95 backdrop-blur border-b border-hairline-light dark:border-hairline-dark text-body-sm">
          <SaveStatusLine status={editor.status} />
          <button
            onClick={handleClose}
            className="h-11 w-11 -me-2 grid place-items-center rounded-xl text-ink-3-light dark:text-ink-3-dark hover:text-ink-light dark:hover:text-ink-dark hover:bg-raised-light dark:hover:bg-raised-dark transition-colors"
            title="סגור"
            aria-label="סגור"
          >
            <X size={24} strokeWidth={2} />
          </button>
        </div>

        {/* Claude וטיפים (v1.42.0): צ'יפ במקום שתי תיבות ההסבר שהיו בתחתית,
            וכל ההסברים מאחורי "טיפים" */}
        <div className="flex flex-wrap items-center gap-2 pt-3">
          <ClaudeAccessChip
            note={note}
            category={
              noteCategory && {
                name: noteCategory.name,
                isSensitive: noteCategory.isSensitive === true,
                isReadOnly: noteCategory.isReadOnly === true,
              }
            }
            canChange={isOwner}
            onChange={handleClaudeAccess}
          />
          <NoteTips templateType={note.templateType} />
          {onTogglePin && (
            <button
              onClick={() => onTogglePin(note.id, !note.isPinned)}
              className={`ms-auto h-9 w-9 grid place-items-center rounded-full transition-colors hover:bg-raised-light dark:hover:bg-raised-dark ${
                note.isPinned ? 'text-cat-orange dark:text-cat-orange-dark' : 'text-ink-3-light dark:text-ink-3-dark'
              }`}
              title={note.isPinned ? 'ביטול נעיצה' : 'נעיצה למעלה'}
              aria-label={note.isPinned ? 'ביטול נעיצה' : 'נעיצה למעלה'}
              aria-pressed={note.isPinned}
            >
              <Pin size={20} strokeWidth={1.75} fill={note.isPinned ? 'currentColor' : 'none'} />
            </button>
          )}
        </div>

        {/* כותרת */}
        <div className="mb-4 pb-4 border-b border-hairline-light dark:border-hairline-dark pt-3">
          <Input
            type="text"
            value={title}
            onChange={(e) => handleTitleChange(e.target.value)}
            readOnly={editor.writesBlocked || editor.gone}
            maxLength={LENGTH_LIMITS.NOTE_TITLE}
            className="text-2xl font-bold text-ink-light dark:text-ink-dark mb-2 border-none focus:ring-2 focus:ring-brand/40 dark:focus:ring-brand-dark/40 rounded px-2 dark:bg-surface-dark"
            placeholder="כותרת הפתק..."
          />
          <div className="flex flex-wrap items-center gap-2 text-body-sm text-ink-3-light dark:text-ink-3-dark px-2">
            <span className="inline-flex items-center gap-1.5">
              <TemplateIcon size={16} strokeWidth={1.75} />
              {getTemplateLabel(note.templateType)}
            </span>
            {note.createdVia === 'mcp' && (
              <>
                <span>•</span>
                <span className="inline-flex items-center gap-1 text-brand dark:text-brand-dark">
                  <Sparkles size={14} strokeWidth={2} />
                  נוצר ע״י Claude
                </span>
              </>
            )}
          </div>
        </div>

        {openElsewhere && (
          <div
            role="status"
            className="mb-4 rounded-lg bg-brand-soft dark:bg-brand-soft-dark text-brand-text dark:text-brand-text-dark p-3 text-sm"
          >
            {/* ההסבר (מה קורה כששניכם משנים) עבר ל"טיפים" */}
            👥 {openElsewhere}
          </div>
        )}

        {/* הפתק כבר לא זמין (v1.44.6): לא ממשיכים לכתוב לתוך הריק */}
        {editor.gone && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 text-amber-900 dark:text-amber-100 p-3 text-sm"
          >
            <p className="font-medium">הפתק הזה כבר לא זמין לך</p>
            <p className="mt-1">
              השיתוף הוסר או שהפתק נמחק, ולכן שינויים כאן לא נשמרים.
              {editor.discarded ? ' מה שכתבת ולא נשמר מופיע למטה להעתקה.' : ''}
            </p>
          </div>
        )}

        {/* התנגשות עם שינוי מרחוק (C-1): השמירה עצרה, המשתמש בוחר */}
        {conflict && <NoteConflictPanel onReload={editor.reloadRemote} onSaveMine={editor.saveMineAsNew} />}
        {editor.discarded && (
          <DiscardedTextPanel
            text={editor.discarded}
            templateType={note.templateType}
            onDismiss={editor.dismissDiscarded}
          />
        )}

        {/* תוכן */}
        <div className="mb-6">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-lg font-semibold text-ink-light dark:text-ink-dark">תוכן:</h3>
            {(editor.writesBlocked || editor.gone) && (
              <span
                className="inline-flex items-center gap-1.5 text-body-sm h-9 px-3 rounded-lg bg-amber-50 dark:bg-amber-950 text-amber-900 dark:text-amber-100 border border-amber-300 dark:border-amber-800"
                title={editor.gone ? 'הפתק כבר לא זמין' : 'יש גרסה חדשה של האפליקציה. רעננו כדי לערוך'}
              >
                <Eye size={16} strokeWidth={1.75} />
                לצפייה בלבד
              </span>
            )}
          </div>
          {renderContent()}
        </div>

        {/* תגיות */}
        {note.tags.length > 0 && (
          <div className="mb-6">
            <h3 className="text-lg font-semibold text-ink-light dark:text-ink-dark mb-3">תגיות:</h3>
            <div className="flex flex-wrap gap-2">
              {note.tags.map((tag) => (
                <span
                  key={tag}
                  className="px-3 py-1.5 bg-brand-soft dark:bg-brand-soft-dark text-brand-text dark:text-brand-text-dark text-sm rounded-full"
                >
                  #{tag}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* תפריט שיתוף חיצוני */}
        {showShareMenu && (
          <div className="mb-4 p-4 bg-raised-light dark:bg-raised-dark rounded-lg border border-hairline-light dark:border-hairline-dark">
            <h3 className="text-sm font-semibold text-ink-light dark:text-ink-dark mb-3">שתף פתק:</h3>
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => {
                  shareViaWhatsApp(note);
                  setShowShareMenu(false);
                }}
                size="sm"
                variant="outline"
                className="flex items-center gap-2"
              >
                <span className="text-success dark:text-success-dark">📱</span>
                WhatsApp
              </Button>
              <Button
                onClick={() => {
                  shareViaEmail(note);
                  setShowShareMenu(false);
                }}
                size="sm"
                variant="outline"
                className="flex items-center gap-2"
              >
                <span>📧</span>
                אימייל
              </Button>
              <Button onClick={handleCopy} size="sm" variant="outline" className="flex items-center gap-2">
                <span>{copySuccess ? '✓' : '📋'}</span>
                {copySuccess ? 'הועתק!' : 'העתק'}
              </Button>
            </div>
          </div>
        )}

        {/* העברה לקטגוריה */}
        {showMoveMenu && categories.length > 0 && (
          <div className="mb-4 p-4 bg-raised-light dark:bg-raised-dark rounded-lg border border-hairline-light dark:border-hairline-dark">
            <h3 className="text-sm font-semibold text-ink-light dark:text-ink-dark mb-3">
              העבר לקטגוריה:
            </h3>
            <div className="grid grid-cols-2 gap-2">
              {categories
                .filter((category) => category.id !== note.categoryId)
                .map((category) => (
                  <Button
                    key={category.id}
                    onClick={() => handleMoveToCategory(category.id)}
                    size="sm"
                    variant="outline"
                    className="flex items-center gap-2 justify-start"
                  >
                    <span className="text-lg">{category.icon}</span>
                    <span className="truncate">{category.name}</span>
                  </Button>
                ))}
            </div>
          </div>
        )}

        {/* פעולות משניות (v1.42.0): שורה שקטה בתחתית, בלי כפתורים אדומים גדולים.
            "מחיקה" היא תמיד העברה לארכיון, וכך גם כתוב. הסגירה ב-X שבפס העליון */}
        <footer className="pt-3 mt-2 border-t border-hairline-light dark:border-hairline-dark">
          <div className="flex flex-wrap items-center gap-1 -mx-2">
            <FooterAction icon={Share2} label="שליחה" onClick={handleShare} />
            {isOwner && (
              <FooterAction
                icon={Users}
                label={isShared ? `משותף (${note.sharedWith.length})` : 'שיתוף'}
                onClick={() => setShowShareManagement(true)}
              />
            )}
            {/* העברה - רק לבעלים. ה-rules דוחים העברה משותף (C6 / SH-2) */}
            {isOwner && onMoveToCategory && categories.length > 1 && (
              <FooterAction icon={FolderInput} label="העבר לקטגוריה" onClick={() => setShowMoveMenu((previous) => !previous)} />
            )}
            {/* ההיסטוריה - לבעלים בלבד (v1.44.2): גרסאות מלפני השיתוף לא נחשפות לשותף */}
            {isOwner && <FooterAction icon={History} label="היסטוריה" onClick={handleOpenHistory} />}
            {isOwner
              ? onDelete && <FooterAction icon={Archive} label="העבר לארכיון" onClick={handleDelete} />
              : <FooterAction icon={LogOut} label="הסר אותי" onClick={handleLeave} />}
          </div>
          <p className="mt-2 text-body-sm text-ink-3-light dark:text-ink-3-dark">
            {!isOwner && isShared && <span>משותף איתך · </span>}
            עודכן{' '}
            {note.updatedAt.toDate().toLocaleDateString('he-IL', {
              year: 'numeric',
              month: 'long',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            })}
          </p>
        </footer>
      </div>

      {showHistory && (
        <NoteHistory note={note} onClose={() => setShowHistory(false)} onRestored={handleRestored} />
      )}

      {showShareManagement && (
        <ShareManagement
          itemType="note"
          itemId={note.id}
          itemName={note.title}
          currentSharedWith={note.sharedWith}
          onShare={(email) => noteAPI.shareNoteWithUser(note.id, email)}
          onUnshare={(userId) => noteAPI.unshareNoteWithUser(note.id, userId)}
          onClose={() => setShowShareManagement(false)}
        />
      )}
    </Modal>
  );
};

/** פעולה בשורת התחתית: טקסט קטן עם אייקון, בלי מסגרת ובלי צבע אזהרה */
const FooterAction: React.FC<{ icon: typeof Archive; label: string; onClick: () => void }> = ({
  icon: Icon,
  label,
  onClick,
}) => (
  <button
    type="button"
    onClick={onClick}
    className="inline-flex items-center gap-1.5 h-10 px-2 rounded-lg text-body-sm text-ink-2-light dark:text-ink-2-dark hover:bg-raised-light dark:hover:bg-raised-dark hover:text-ink-light dark:hover:text-ink-dark transition-colors"
  >
    <Icon size={16} strokeWidth={1.75} />
    {label}
  </button>
);
