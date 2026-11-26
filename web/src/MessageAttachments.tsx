import { useState } from 'react';
import { artifactContentUrl, artifactDownloadUrl } from '../../shared/artifacts';
import { isImageName } from '../../shared/attachments';
import { Icon } from './Icon';

/** One attached image: the picture itself, or a file chip when it can no longer be shown (deleted, unreadable). */
function AttachedImage({ sessionId, name, single, onOpen }: { sessionId: string; name: string; single: boolean; onOpen?(path: string): void }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <AttachedFile sessionId={sessionId} name={name} onOpen={onOpen} />;
  const image = <img src={artifactContentUrl(sessionId, name)} alt={name} loading="lazy" onError={() => setFailed(true)} />;
  return onOpen
    ? <button type="button" className={`attached-image${single ? ' single' : ''}`} title={name} onClick={() => onOpen(name)}>{image}</button>
    : <a className={`attached-image${single ? ' single' : ''}`} title={name} href={artifactDownloadUrl(sessionId, name)} target="_blank" rel="noopener noreferrer">{image}</a>;
}

function AttachedFile({ sessionId, name, onOpen }: { sessionId: string; name: string; onOpen?(path: string): void }) {
  const dot = name.lastIndexOf('.');
  const extension = dot > 0 ? name.slice(dot + 1).toUpperCase().slice(0, 5) : '';
  const body = <><span className="attached-file-icon" aria-hidden><Icon name="file" size={18} /></span><span className="attached-file-text"><strong>{name}</strong>{extension && <small>{extension}</small>}</span></>;
  return onOpen
    ? <button type="button" className="attached-file" title={name} onClick={() => onOpen(name)}>{body}</button>
    : <a className="attached-file" title={name} href={artifactDownloadUrl(sessionId, name)} target="_blank" rel="noopener noreferrer">{body}</a>;
}

/** Files sent with a chat message, shown like a messenger: pictures inline, other files as cards. */
export default function MessageAttachments({ sessionId, names, onOpen }: { sessionId: string; names: readonly string[]; onOpen?(path: string): void }) {
  const images = names.filter(isImageName), files = names.filter(name => !isImageName(name));
  return <div className="message-attachments">
    {images.length > 0 && <div className={`attached-images${images.length > 1 ? ' grid' : ''}`}>
      {images.map(name => <AttachedImage key={name} sessionId={sessionId} name={name} single={images.length === 1} onOpen={onOpen} />)}
    </div>}
    {files.map(name => <AttachedFile key={name} sessionId={sessionId} name={name} onOpen={onOpen} />)}
  </div>;
}
