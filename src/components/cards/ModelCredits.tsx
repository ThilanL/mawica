import { Fragment } from "react";
import { CC_BY_4, modelCreditsFor } from "@/content/modelCredits";

/** Small visible CC BY 4.0 credit for the third-party 3D models in a card's scene and AR view. Renders nothing for other cards. */
export function ModelCredits({ templateKey, className = "" }: { templateKey: string; className?: string }) {
  const credits = modelCreditsFor(templateKey);
  if (credits.length === 0) return null;
  const a = "underline underline-offset-2 hover:text-ivory";
  return (
    <p data-model-credits className={`text-[11px] leading-snug text-ivory/60 ${className}`}>
      3D models:{" "}
      {credits.map((c, i) => (
        <Fragment key={c.source}>
          {i > 0 && (i === credits.length - 1 ? " and " : ", ")}
          &ldquo;<a href={c.source} className={a} target="_blank" rel="noopener noreferrer">{c.title}</a>&rdquo; by <a href={c.authorUrl} className={a} target="_blank" rel="noopener noreferrer">{c.author}</a>
        </Fragment>
      ))}
      {" "}(<a href={CC_BY_4.url} className={a} target="_blank" rel="noopener noreferrer license">{CC_BY_4.name}</a>), modified by mawica.{" "}
      <a href="/terms#credits" className={a}>Credits</a>
    </p>
  );
}
