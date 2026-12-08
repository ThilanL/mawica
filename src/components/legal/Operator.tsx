import { company } from "@/content/company";

/** "Mawica (ABN …)", plus the legal entity line only once the owner has confirmed how to present it (company.legalEntity). */
export function OperatorIdentity() {
  return (
    <>
      <p>
        {company.name} (ABN {company.abn}) operates the website at <a href={company.website}>{company.website.replace(/^https:\/\//, "")}</a>{" "}
        and the card service available there. In these pages, &ldquo;{company.name}&rdquo;, &ldquo;we&rdquo;, &ldquo;us&rdquo; and
        &ldquo;our&rdquo; mean the operator of {company.name}.
      </p>
      {company.legalEntity && (
        <p>
          {company.name} is operated by {company.legalEntity}, {company.entityType} (ABN {company.abn}), based in {company.location}.{" "}
          {company.name} is not registered for GST.
        </p>
      )}
    </>
  );
}

export const Mail = ({ to }: { to: string }) => <a href={`mailto:${to}`}>{to}</a>;
