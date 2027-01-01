'use client';

import React, { FC, useState } from 'react';
import { Autocomplete } from '@mantine/core';
import useSWR from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Button } from '@gitroom/react/form/button';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useUser } from '../layout/user.context';
import type { Integrations } from './calendar.context';

export const CustomerModal: FC<{
  integration: Pick<Integrations, 'id' | 'name' | 'customer'>;
  onClose: () => void;
}> = ({ integration, onClose }) => {
  const t = useT();
  const fetch = useFetch();
  const user = useUser();
  const current = integration.customer?.name || '';
  const [customer, setCustomer] = useState(current);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const { data, error, mutate } = useSWR(
    user?.orgId ? ['/integrations/customers', user.orgId] : null,
    async ([path]) => {
      const response = await fetch(path);
      if (!response.ok) throw new Error('Could not load brands');
      const brands: { name: string }[] = await response.json();
      return Array.from(new Set(brands.map((brand) => brand.name)));
    }
  );

  const save = async (name: string) => {
    if (saving || current === name) return;
    setSaving(true);
    setFailed(false);
    try {
      const response = await fetch(`/integrations/${integration.id}/customer-name`, {
        method: 'PUT',
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error('Could not save brand');
    } catch {
      setSaving(false);
      setFailed(true);
      return;
    }
    void mutate();
    onClose();
  };

  return (
    <div className="relative w-full">
      <p className="mb-[12px] break-words">{integration.name}</p>
      <Autocomplete
        label={t('brand_name_label', 'Brand name')}
        placeholder={t('brand_name_prompt', 'Choose a brand or type a new name')}
        value={customer}
        onChange={setCustomer}
        disabled={saving}
        data={data || []}
      />
      {error && <p role="status">Suggestions unavailable. Enter a brand name.</p>}
      {failed && <p role="alert">Could not update the brand. Try again.</p>}
      <div className="my-[16px] flex flex-wrap gap-[10px]">
        <Button
          disabled={saving || !customer.trim() || customer.trim() === current}
          onClick={() => save(customer.trim())}
        >
          {t('save', 'Save')}
        </Button>
        {!!current && (
          <Button secondary disabled={saving} onClick={() => save('')}>
            {t('remove_from_brand', 'Remove from brand')}
          </Button>
        )}
      </div>
    </div>
  );
};
